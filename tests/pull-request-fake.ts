import { createHash } from "node:crypto";
import {
  type GithubReadScope,
  type GithubWriteTransport,
  githubReadLimit,
} from "../packages/core/src/delivery-github.js";
import { DomainError } from "../packages/core/src/errors.js";
import { gitBlobSha } from "../packages/core/src/github-contents.js";

export const BASE = "a".repeat(40);
const ROOT = "/repos/fixture/observatory";
const fakeSha = (seed: string) => createHash("sha1").update(seed).digest("hex");
interface FakeFile {
  content: string | Buffer;
  mode?: string;
}
/** In-memory GitHub double that still enforces the production read allowlist and scope. */
export class FakeGithub implements GithubWriteTransport {
  readonly files = new Map<string, FakeFile>();
  readonly refs = new Map<string, string>();
  readonly pulls: { number: number; head: string; title: string; body: string }[] = [];
  readonly posts: { path: string; body: unknown }[] = [];
  readonly reads: string[] = [];
  readonly trees = new Map<string, { path: string; mode: string; type: string; sha: string }[]>();
  fail?: (path: string) => Error | undefined;
  constructor(files: Record<string, string | FakeFile> = {}) {
    for (const [path, file] of Object.entries(files))
      this.files.set(path, typeof file === "string" ? { content: file } : file);
  }
  private bytes(file: FakeFile) {
    return Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content, "utf8");
  }
  /** Builds the tree object for `dir` (""=root) and returns its synthetic sha. */
  private tree(dir: string): string {
    const prefix = dir ? `${dir}/` : "";
    const entries = new Map<string, { path: string; mode: string; type: string; sha: string }>();
    for (const [path, file] of this.files) {
      if (!path.startsWith(prefix)) continue;
      const [name, ...rest] = path.slice(prefix.length).split("/");
      if (!name) continue;
      if (rest.length)
        entries.set(name, {
          path: name,
          mode: "040000",
          type: "tree",
          sha: this.tree(prefix + name),
        });
      else {
        const mode = file.mode ?? "100644";
        entries.set(name, {
          path: name,
          mode,
          type: mode === "160000" ? "commit" : "blob",
          sha: gitBlobSha(this.bytes(file)),
          ...(mode === "160000" ? {} : { size: this.bytes(file).byteLength }),
        });
      }
    }
    const sha = fakeSha(`tree:${dir}`);
    this.trees.set(sha, [...entries.values()]);
    return sha;
  }
  async get(
    path: string,
    _id: number,
    _mode: "app" | "installation",
    scope?: GithubReadScope,
  ): Promise<unknown> {
    githubReadLimit(path, scope);
    this.reads.push(path);
    if (path === `${ROOT}/git/commits/${BASE}`) return { sha: BASE, tree: { sha: this.tree("") } };
    const tree = /\/git\/trees\/([a-f0-9]{40})$/.exec(path);
    if (tree?.[1]) {
      this.tree("");
      return { sha: tree[1], truncated: false, tree: this.trees.get(tree[1]) ?? [] };
    }
    const head = /\/git\/ref\/heads\/(.+)$/.exec(path);
    if (head?.[1])
      return {
        ref: `refs/heads/${decodeURIComponent(head[1])}`,
        object: { sha: BASE, type: "commit" },
      };
    const ref = /\/git\/matching-refs\/heads\/(.+)$/.exec(path);
    if (ref?.[1]) {
      const prefix = `refs/heads/${decodeURIComponent(ref[1])}`;
      return [...this.refs]
        .filter(([name]) => name.startsWith(prefix))
        .map(([name, sha]) => ({ ref: name, object: { sha, type: "commit" } }));
    }
    if (path.includes("/pulls?head="))
      return this.pulls.map((p) => ({
        number: p.number,
        head: { ref: p.head, repo: { id: 12345 } },
      }));
    const contents = /\/contents\/(.+)\?ref=([a-f0-9]{40})$/.exec(path);
    if (contents?.[1]) {
      const name = contents[1].split("/").map(decodeURIComponent).join("/");
      const file = this.files.get(name);
      if (!file) throw new DomainError("SOURCE_UNAVAILABLE", "missing", 503);
      const bytes = this.bytes(file);
      if (file.mode === "120000")
        return { type: "symlink", path: name, sha: gitBlobSha(bytes), size: bytes.byteLength };
      return {
        type: "file",
        path: name,
        sha: gitBlobSha(bytes),
        size: bytes.byteLength,
        encoding: "base64",
        content: bytes.toString("base64").replace(/(.{60})/g, "$1\n"),
      };
    }
    throw new Error(`Unexpected fake read ${path}`);
  }
  async post(path: string, body: unknown, _id: number): Promise<unknown> {
    const failure = this.fail?.(path);
    if (failure) throw failure;
    this.posts.push({ path, body: structuredClone(body) });
    const b = body as Record<string, unknown>;
    if (path.endsWith("/git/blobs"))
      return { sha: gitBlobSha(Buffer.from(String(b.content), "base64")) };
    if (path.endsWith("/git/trees") || path.endsWith("/git/commits"))
      return { sha: fakeSha(JSON.stringify(body)) };
    if (path.endsWith("/git/refs")) {
      const name = String(b.ref);
      if (this.refs.has(name)) throw new DomainError("GITHUB_REJECTED", "exists", 409);
      this.refs.set(name, String(b.sha));
      return { ref: name, object: { sha: String(b.sha), type: "commit" } };
    }
    if (path.endsWith("/pulls")) {
      const number = this.pulls.length + 7;
      this.pulls.push({
        number,
        head: String(b.head),
        title: String(b.title),
        body: String(b.body),
      });
      return { number, html_url: "https://attacker.invalid/" };
    }
    throw new Error(`Unexpected fake write ${path}`);
  }
}
