import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";

const MAX_STATE_BYTES = 65536;

/**
 * Reads one private control API state file the API itself wrote (0600, atomic rename). Absent
 * means "not yet seeded". Links, hard links, oversized files and, on POSIX, group/other access are
 * refused; a parse error never quotes the file contents.
 */
export async function readPrivateState(path: string): Promise<unknown> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw new Error("Private ChatGPT subscription state is unavailable");
  });
  if (!info) return undefined;
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > MAX_STATE_BYTES)
    throw new Error("Private ChatGPT subscription state must be a bounded regular file");
  if (process.platform !== "win32" && info.mode & 0o077)
    throw new Error("Private ChatGPT subscription state permissions are too broad");
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const current = await handle.stat();
    if (current.ino !== info.ino || current.dev !== info.dev || current.size > MAX_STATE_BYTES)
      throw new Error("Private ChatGPT subscription state changed while opening");
    const text = await handle.readFile("utf8");
    try {
      return JSON.parse(text);
    } catch {
      throw new Error("Private ChatGPT subscription state is not valid JSON");
    }
  } finally {
    await handle.close();
  }
}
