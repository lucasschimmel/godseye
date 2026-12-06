import { describe, expect, it } from "vitest";
import { CELL_ABANDONED, cellHoldsEnvironment } from "../packages/core/src/cell-hold.js";

describe("composed cell environment hold", () => {
  it("serves only from ready and frees an abandoned intent's environment", () => {
    expect(cellHoldsEnvironment({ state: "ready", errorCode: null })).toBe(false);
    expect(cellHoldsEnvironment({ state: "released", errorCode: CELL_ABANDONED })).toBe(false);
  });

  it("keeps every other state held, including a released cell with allocations", () => {
    for (const state of [
      "preparing",
      "queued",
      "waiting",
      "interrupted",
      "stopping",
      "stopped",
      "resuming",
      "releasing",
      "released",
    ])
      expect(cellHoldsEnvironment({ state, errorCode: null })).toBe(true);
    expect(cellHoldsEnvironment({ state: "preparing", errorCode: CELL_ABANDONED })).toBe(true);
  });
});
