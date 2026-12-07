import { DomainError } from "./errors.js";
import { isSafeRepositoryPath } from "./github-contents-paths.js";

export type PatchFileMode = "100644" | "100755";
export interface PatchLine {
  op: " " | "-" | "+";
  text: string;
  /** `\ No newline at end of file` followed this line. */
  noEol: boolean;
}
export interface PatchHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: PatchLine[];
}
export interface FilePatch {
  path: string;
  kind: "add" | "modify" | "delete";
  /** Declared regular mode, when the diff states one. */
  mode: PatchFileMode | null;
  /** Abbreviated pre-image blob identity from the `index` line, when present. */
  oldBlob: string | null;
  hunks: PatchHunk[];
}
export const PATCH_LIMITS = { maxFiles: 64, maxHunks: 512 } as const;
const REFUSED_HEADERS = [
  "old mode",
  "new mode",
  "rename ",
  "copy ",
  "similarity index",
  "dissimilarity index",
  "Binary files",
  "GIT binary patch",
];
const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/;
const INDEX = /^index ([0-9a-f]{7,40})\.\.([0-9a-f]{7,40})(?: ([0-7]{6}))?$/;
const MODE = /^(new|deleted) file mode ([0-7]{6})$/;

export function patchRejected(reason: string): never {
  throw new DomainError("PATCH_REJECTED", `Patch refused: ${reason}`, 409);
}
function regularMode(mode: string): PatchFileMode {
  if (mode !== "100644" && mode !== "100755") patchRejected("non-regular file mode");
  return mode;
}
/** `diff --git a/P b/P` with an identical, safe, unquoted path; renames are refused. */
function diffPath(line: string) {
  const rest = line.slice("diff --git a/".length);
  const length = (rest.length - 3) / 2;
  const path = Number.isInteger(length) ? rest.slice(0, length) : "";
  if (rest !== `${path} b/${path}` || path.startsWith('"') || !isSafeRepositoryPath(path))
    patchRejected("unsafe or renamed path");
  return path;
}
interface Cursor {
  lines: string[];
  at: number;
}
function parseHeader(cursor: Cursor, file: FilePatch) {
  let oldSide: string | null = null,
    newSide: string | null = null;
  while (cursor.at < cursor.lines.length) {
    const line = cursor.lines[cursor.at] ?? "";
    if (line.startsWith("@@") || line.startsWith("diff --git ")) break;
    cursor.at++;
    if (REFUSED_HEADERS.some((h) => line.startsWith(h))) patchRejected("binary, mode or rename");
    const mode = MODE.exec(line);
    const index = INDEX.exec(line);
    if (mode?.[1] && mode[2]) {
      file.kind = mode[1] === "new" ? "add" : "delete";
      file.mode = regularMode(mode[2]);
    } else if (index?.[1]) {
      file.oldBlob = /^0+$/.test(index[1]) ? null : index[1];
      if (index[3]) file.mode = regularMode(index[3]);
    } else if (line.startsWith("--- ")) oldSide = line.slice(4);
    else if (line.startsWith("+++ ")) newSide = line.slice(4);
    else patchRejected("unrecognized header");
  }
  if (oldSide === null && newSide === null) return;
  const expectedOld = file.kind === "add" ? "/dev/null" : `a/${file.path}`;
  const expectedNew = file.kind === "delete" ? "/dev/null" : `b/${file.path}`;
  if (oldSide !== expectedOld || newSide !== expectedNew) patchRejected("inconsistent file header");
}
function parseHunk(cursor: Cursor, header: string): PatchHunk {
  const match = HUNK.exec(header);
  if (!match) return patchRejected("malformed hunk header");
  const hunk: PatchHunk = {
    oldStart: Number(match[1]),
    oldCount: match[2] === undefined ? 1 : Number(match[2]),
    newStart: Number(match[3]),
    newCount: match[4] === undefined ? 1 : Number(match[4]),
    lines: [],
  };
  let oldLeft = hunk.oldCount,
    newLeft = hunk.newCount;
  while (oldLeft > 0 || newLeft > 0) {
    const line = cursor.lines[cursor.at++];
    if (line === undefined) patchRejected("truncated hunk");
    const op = line[0];
    if (op === "\\" && hunk.lines.length) {
      (hunk.lines.at(-1) as PatchLine).noEol = true;
      continue;
    }
    if (op !== " " && op !== "-" && op !== "+") patchRejected("malformed hunk line");
    if (op !== "+") oldLeft--;
    if (op !== "-") newLeft--;
    if (oldLeft < 0 || newLeft < 0) patchRejected("hunk line counts differ");
    hunk.lines.push({ op, text: line.slice(1), noEol: false });
  }
  if (cursor.lines[cursor.at]?.startsWith("\\") && hunk.lines.length) {
    (hunk.lines.at(-1) as PatchLine).noEol = true;
    cursor.at++;
  }
  return hunk;
}
/** Strict git-style unified diff parser: one entry per path, no renames, binaries or mode changes. */
export function parseUnifiedDiff(patch: string): FilePatch[] {
  const lines = patch.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const cursor: Cursor = { lines, at: 0 };
  const files: FilePatch[] = [];
  let hunks = 0;
  while (cursor.at < lines.length) {
    const line = lines[cursor.at++] ?? "";
    if (!line.startsWith("diff --git ")) patchRejected("expected a file diff");
    const file: FilePatch = {
      path: diffPath(line),
      kind: "modify",
      mode: null,
      oldBlob: null,
      hunks: [],
    };
    parseHeader(cursor, file);
    while (lines[cursor.at]?.startsWith("@@")) {
      file.hunks.push(parseHunk(cursor, lines[cursor.at++] ?? ""));
      if (++hunks > PATCH_LIMITS.maxHunks) patchRejected("too many hunks");
    }
    if (file.kind === "modify" && !file.hunks.length) patchRejected("empty modification");
    if (files.some((f) => f.path === file.path)) patchRejected("duplicate path");
    files.push(file);
    if (files.length > PATCH_LIMITS.maxFiles) patchRejected("too many files");
  }
  if (!files.length) patchRejected("no file changes");
  return files;
}
function splitLines(text: string) {
  if (text === "") return { lines: [] as string[], eol: true };
  const lines = text.split("\n");
  const eol = lines.at(-1) === "";
  if (eol) lines.pop();
  return { lines, eol };
}
interface Applied {
  out: string[];
  cursor: number;
  lastFromHunk: boolean;
  lastNoEol: boolean;
}
function applyHunk(base: { lines: string[]; eol: boolean }, hunk: PatchHunk, state: Applied) {
  const start = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1;
  if (start < state.cursor || start > base.lines.length) patchRejected("hunk out of order");
  state.out.push(...base.lines.slice(state.cursor, start));
  if (start > state.cursor) state.lastFromHunk = false;
  state.cursor = start;
  for (const line of hunk.lines) {
    if (line.op !== "+") {
      if (base.lines[state.cursor] !== line.text) patchRejected("context mismatch");
      const last = state.cursor === base.lines.length - 1;
      if (line.noEol !== (last && !base.eol)) patchRejected("end-of-file mismatch");
      state.cursor++;
    }
    if (line.op !== "-") {
      state.out.push(line.text);
      state.lastFromHunk = true;
      state.lastNoEol = line.noEol;
    }
  }
}
/**
 * Applies one parsed file diff to its exact base text: exact line numbers and context, no fuzz,
 * no offset search. Returns the new text, or null when the file is deleted.
 */
export function applyFilePatch(file: FilePatch, base: string | null): string | null {
  if ((file.kind === "add") !== (base === null)) patchRejected("file presence differs");
  const source = splitLines(base ?? "");
  const state: Applied = { out: [], cursor: 0, lastFromHunk: false, lastNoEol: false };
  for (const hunk of file.hunks) applyHunk(source, hunk, state);
  const tail = source.lines.slice(state.cursor);
  state.out.push(...tail);
  if (file.kind === "delete") {
    if (state.out.length) patchRejected("deletion does not remove the whole file");
    return null;
  }
  if (!state.out.length) return "";
  const eol = tail.length ? source.eol : state.lastFromHunk ? !state.lastNoEol : true;
  return state.out.join("\n") + (eol ? "\n" : "");
}
