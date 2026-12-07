import { describe, expect, it } from "vitest";
import { applyFilePatch, parseUnifiedDiff } from "../packages/core/src/pull-requests-patch.js";

const apply = (patch: string, base: string | null) => {
  const [file] = parseUnifiedDiff(patch);
  if (!file) throw new Error("Missing file patch");
  return applyFilePatch(file, base);
};
const modify = [
  "diff --git a/src/app.ts b/src/app.ts",
  "index 1234567..89abcde 100644",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -2,3 +2,3 @@ function main() {",
  " one",
  "-two",
  "+TWO",
  " three",
  "",
].join("\n");

describe("strict unified diff applier", () => {
  it("applies an exact-context modification", () => {
    expect(apply(modify, "zero\none\ntwo\nthree\nfour\n")).toBe("zero\none\nTWO\nthree\nfour\n");
    const [file] = parseUnifiedDiff(modify);
    expect(file).toMatchObject({ path: "src/app.ts", kind: "modify", mode: "100644" });
  });
  it("refuses a context mismatch instead of fuzzing or searching offsets", () => {
    expect(() => apply(modify, "zero\none\ntwo\nTHREE\nfour\n")).toThrow(
      expect.objectContaining({ code: "PATCH_REJECTED" }),
    );
    // The same lines one position later must not be found by offset search.
    expect(() => apply(modify, "pad\nzero\none\ntwo\nthree\n")).toThrow(
      expect.objectContaining({ code: "PATCH_REJECTED" }),
    );
  });
  it.each(["../etc/passwd", "/etc/passwd", "a/../../x", ".git/config", "dir\\file"])(
    "refuses the unsafe path %s",
    (path) => {
      const patch = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-a\n+b\n`;
      expect(() => parseUnifiedDiff(patch)).toThrow(
        expect.objectContaining({ code: "PATCH_REJECTED" }),
      );
    },
  );
  it.each([
    [
      "rename",
      "diff --git a/a.txt b/b.txt\nsimilarity index 90%\nrename from a.txt\nrename to b.txt\n",
    ],
    [
      "binary",
      "diff --git a/a.bin b/a.bin\nindex 1234567..89abcde 100644\nBinary files a/a.bin and b/a.bin differ\n",
    ],
    ["mode change", "diff --git a/a.sh b/a.sh\nold mode 100644\nnew mode 100755\n"],
    [
      "symlink",
      "diff --git a/l b/l\nnew file mode 120000\n--- /dev/null\n+++ b/l\n@@ -0,0 +1 @@\n+target\n",
    ],
    ["quoted path", 'diff --git "a/x y" "b/x y"\n'],
    ["miscounted hunk", "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,2 +1,2 @@\n-a\n+b\n"],
  ])("refuses %s patches", (_name, patch) => {
    expect(() => parseUnifiedDiff(patch)).toThrow(
      expect.objectContaining({ code: "PATCH_REJECTED" }),
    );
  });
  it("creates a new file and refuses it when the path already exists", () => {
    const patch =
      "diff --git a/docs/new.md b/docs/new.md\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/docs/new.md\n@@ -0,0 +1,2 @@\n+# Title\n+body\n";
    expect(apply(patch, null)).toBe("# Title\nbody\n");
    expect(() => apply(patch, "existing\n")).toThrow(
      expect.objectContaining({ code: "PATCH_REJECTED" }),
    );
  });
  it("deletes a file only when the hunk removes all of it", () => {
    const patch =
      "diff --git a/old.txt b/old.txt\ndeleted file mode 100644\nindex 1111111..0000000\n--- a/old.txt\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-a\n-b\n";
    expect(apply(patch, "a\nb\n")).toBeNull();
    expect(() => apply(patch, "a\nb\nc\n")).toThrow(
      expect.objectContaining({ code: "PATCH_REJECTED" }),
    );
  });
  it("honours end-of-file newline markers exactly", () => {
    const patch =
      "diff --git a/m.txt b/m.txt\n--- a/m.txt\n+++ b/m.txt\n@@ -1 +1 @@\n-before\n\\ No newline at end of file\n+after\n";
    expect(apply(patch, "before")).toBe("after\n");
    expect(() => apply(patch, "before\n")).toThrow(
      expect.objectContaining({ code: "PATCH_REJECTED" }),
    );
  });
  it("refuses duplicate paths and empty patches", () => {
    expect(() => parseUnifiedDiff(`${modify}${modify}`)).toThrow();
    expect(() => parseUnifiedDiff("")).toThrow(expect.objectContaining({ code: "PATCH_REJECTED" }));
  });
});
