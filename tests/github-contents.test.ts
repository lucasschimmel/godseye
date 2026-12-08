import { describe, expect, it } from "vitest";
import { FetchGithubAppTransport, githubReadLimit } from "../packages/core/src/delivery-github.js";
import {
  githubContentsReader,
  isLockfilePath,
  readFileAt,
} from "../packages/core/src/github-contents.js";
import { repository } from "./helpers.js";
import { BASE, FakeGithub } from "./pull-request-fake.js";

const root = "/repos/fixture/observatory";
const contents = (path: string) => `${root}/contents/${path}?ref=${BASE}`;

describe("allowlisted GitHub contents reads", () => {
  it.each(["bun.lock", "apps/package-lock.json", "Cargo.lock", "svc/go.sum"])(
    "allows the fixed lockfile %s at root or one level deep",
    (path) => {
      expect(isLockfilePath(path)).toBe(true);
      expect(githubReadLimit(contents(path))).toBe(8 * 1024 * 1024);
    },
  );
  it.each([
    "a/b/bun.lock",
    "README.md",
    "../bun.lock",
    "%2E%2E/bun.lock",
    ".git/bun.lock",
    "/bun.lock",
    "apps\\bun.lock",
  ])("refuses %s without an operation scope", (path) => {
    expect(() => githubReadLimit(contents(path))).toThrow(
      expect.objectContaining({ code: "FORBIDDEN" }),
    );
  });
  it("refuses a contents read without an exact commit ref", () => {
    expect(() => githubReadLimit(`${root}/contents/bun.lock?ref=main`)).toThrow();
    expect(() => githubReadLimit(`${root}/contents/bun.lock`)).toThrow();
  });
  it("allows a touched path only inside its operation scope", () => {
    expect(() => githubReadLimit(contents("src/app.ts"))).toThrow();
    expect(githubReadLimit(contents("src/app.ts"), { contentPaths: new Set(["src/app.ts"]) })).toBe(
      8 * 1024 * 1024,
    );
  });
  it("rejects write routes outside Git Data and pull creation before authorization", async () => {
    let authorized = false;
    const transport = new FetchGithubAppTransport(
      async () => "read",
      async () => Response.json({}),
      async () => {
        authorized = true;
        return "write";
      },
    );
    await expect(
      transport.post(`${root}/merges`, {}, repository.installationId),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      transport.post(`${root}/git/refs/heads/main`, {}, repository.installationId),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(authorized).toBe(false);
  });
  it.each([403, 404])("maps write status %s to GITHUB_WRITE_NOT_GRANTED", async (status) => {
    const transport = new FetchGithubAppTransport(
      async () => "read",
      async () => new Response("remote text", { status }),
      async () => "write",
    );
    await expect(
      transport.post(`${root}/git/blobs`, {}, repository.installationId),
    ).rejects.toMatchObject({ code: "GITHUB_WRITE_NOT_GRANTED", status: 409 });
  });
  it("treats a missing write authorizer as not granted", async () => {
    const transport = new FetchGithubAppTransport(async () => "read");
    await expect(
      transport.post(`${root}/pulls`, {}, repository.installationId),
    ).rejects.toMatchObject({ code: "GITHUB_WRITE_NOT_GRANTED" });
  });
});

describe("readRepositoryLockfiles", () => {
  it("returns decoded lockfiles at root and one level deep only", async () => {
    const github = new FakeGithub({
      "bun.lock": "root lock\n",
      "README.md": "not a lockfile",
      "apps/web/package-lock.json": "too deep",
      "svc/go.sum": "module v1\n",
      "svc/main.go": "package main",
      "link/Cargo.lock": { content: "target", mode: "120000" },
      "mod/Gemfile.lock": { content: "", mode: "160000" },
    });
    const files = await githubContentsReader(github).readRepositoryLockfiles({ repository }, BASE);
    expect(files).toEqual([
      { path: "bun.lock", content: "root lock\n" },
      { path: "svc/go.sum", content: "module v1\n" },
    ]);
    expect(github.reads.some((r) => r.includes("README") || r.includes("link/"))).toBe(false);
  });
  it("refuses symlink, directory and missing-ref reads", async () => {
    const github = new FakeGithub({ "Cargo.lock": { content: "x", mode: "120000" } });
    await expect(readFileAt(github, repository, "Cargo.lock", BASE)).rejects.toMatchObject({
      code: "GITHUB_CONTENT_REJECTED",
    });
    await expect(
      githubContentsReader(github).readRepositoryLockfiles({ repository: null }, BASE),
    ).rejects.toMatchObject({ code: "REPOSITORY_REQUIRED" });
    await expect(
      githubContentsReader(github).readRepositoryLockfiles({ repository }, "main"),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
  it("refuses content whose bytes do not match the Git blob identity", async () => {
    const github = new FakeGithub({ "bun.lock": "genuine" });
    const get = github.get.bind(github);
    github.get = async (...args) => {
      const value = (await get(...args)) as Record<string, unknown>;
      return args[0].includes("/contents/")
        ? { ...value, content: Buffer.from("tampere").toString("base64") }
        : value;
    };
    await expect(readFileAt(github, repository, "bun.lock", BASE)).rejects.toMatchObject({
      code: "GITHUB_CONTENT_REJECTED",
    });
  });
});
