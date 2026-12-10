import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** Boards copies the console's design tokens; this keeps both palettes identical. */
const SHARED_TOKENS = [
  "--bg",
  "--surface",
  "--surface-2",
  "--raised",
  "--hover",
  "--line",
  "--line-strong",
  "--text",
  "--text-2",
  "--text-3",
  "--accent",
  "--accent-ink",
  "--ok",
  "--danger",
  "--overlay",
  "--r-xs",
  "--r-sm",
  "--r",
] as const;

function block(css: string, selector: string): Map<string, string> {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`missing ${selector}`);
  const body = css.slice(start, css.indexOf("}", start));
  const tokens = new Map<string, string>();
  for (const match of body.matchAll(/(--[\w-]+):\s*([^;]+);/g))
    if (match[1] && match[2]) tokens.set(match[1], match[2].trim());
  return tokens;
}

const consoleCss = readFileSync("apps/console/src/styles/theme.css", "utf8");
const boardsCss = readFileSync("apps/boards/src/styles.css", "utf8");

describe("boards design tokens", () => {
  for (const selector of [":root", ':root[data-theme="light"]'])
    it(`match the console's ${selector} palette`, () => {
      const expected = block(consoleCss, selector);
      const actual = block(boardsCss, selector);

      const drift = SHARED_TOKENS.filter((token) => actual.get(token) !== expected.get(token));

      expect(drift).toEqual([]);
    });
});
