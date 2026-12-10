import { describe, expect, it } from "vitest";
import { boardsUrl } from "../apps/console/src/lib/boards-link";

describe("console link to Boards", () => {
  it("points the hosted console at the boards host of the same domain", () => {
    const url = boardsUrl({ protocol: "https:", hostname: "console.godseye.lucasschimmel.fr" });

    expect(url).toBe("https://boards.godseye.lucasschimmel.fr/");
  });

  it("points a local console at the local Boards dev server", () => {
    expect(boardsUrl({ protocol: "http:", hostname: "localhost" })).toBe("http://localhost:4500/");
    expect(boardsUrl({ protocol: "http:", hostname: "127.0.0.1" })).toBe("http://127.0.0.1:4500/");
  });

  it("shows no link when no Boards address can be derived", () => {
    expect(boardsUrl({ protocol: "https:", hostname: "admin.example.test" })).toBeUndefined();
  });
});
