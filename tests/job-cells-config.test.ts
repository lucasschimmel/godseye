import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadConfiguration } from "../apps/control-api/src/config.js";
import type { LocalInngestCell } from "../apps/control-api/src/inngest-config.js";
import {
  jobCellsFromEnvironment,
  type NativeJobCell,
  parseComposedCells,
  parseJobCells,
} from "../apps/control-api/src/job-cells-config.js";

/** Metadata-only cells; these ports are never opened by this file. */
const nativeCell = (index = 0): NativeJobCell => ({
  engine: "native",
  projectId: randomUUID(),
  environmentId: randomUUID(),
  applicationPort: 45700 + index,
});
const inngestCell = (index = 0): LocalInngestCell => ({
  projectId: randomUUID(),
  environmentId: randomUUID(),
  enginePort: 45800 + index * 6,
  workerPort: 45801 + index * 6,
  applicationPort: 45802 + index * 6,
  gatewayPort: 45803 + index * 6,
  gatewayGrpcPort: 45804 + index * 6,
  executorGrpcPort: 45805 + index * 6,
});

describe("per-cell job engine selection", () => {
  describe("parseComposedCells", () => {
    it("keeps a legacy entry without engine as an Inngest cell", () => {
      const legacy = inngestCell();

      const parsed = parseComposedCells(JSON.stringify([legacy]));

      expect(parsed).toEqual([{ ...legacy, engine: "inngest" }]);
    });

    it("accepts a native hosted cell beside a legacy Inngest entry", () => {
      const native = nativeCell();
      const legacy = inngestCell(1);

      const parsed = parseComposedCells(JSON.stringify([native, legacy]));

      expect(parsed.map((cell) => cell.engine)).toEqual(["native", "inngest"]);
    });

    it("refuses a native entry carrying Inngest listener ports", () => {
      const invalid = { ...inngestCell(), engine: "native" };

      const parse = () => parseComposedCells(JSON.stringify([invalid]));

      expect(parse).toThrow();
    });

    it("refuses two hosted cells for one environment", () => {
      const native = nativeCell();
      const duplicate = { ...nativeCell(1), environmentId: native.environmentId };

      const parse = () => parseComposedCells(JSON.stringify([native, duplicate]));

      expect(parse).toThrow(/distinct/);
    });
  });

  describe("parseJobCells", () => {
    it("accepts a native cell that declares only its application listener", () => {
      const cell = nativeCell();

      const parsed = parseJobCells(JSON.stringify([cell]));

      expect(parsed).toEqual([cell]);
    });

    it("accepts native and Inngest cells side by side", () => {
      const native = nativeCell();
      const inngest = { ...inngestCell(), engine: "inngest" as const };

      const parsed = parseJobCells(JSON.stringify([native, inngest]));

      expect(parsed).toEqual([native, inngest]);
    });

    it("rejects a native cell carrying Inngest listener fields", () => {
      const cell = { ...nativeCell(), enginePort: 45790 };

      expect(() => parseJobCells(JSON.stringify([cell]))).toThrow();
    });

    it("rejects a cell without an explicit engine", () => {
      const { engine: _engine, ...cell } = nativeCell();

      expect(() => parseJobCells(JSON.stringify([cell]))).toThrow();
    });

    it("rejects a listener port shared between a native and an Inngest cell", () => {
      const inngest = { ...inngestCell(), engine: "inngest" as const };
      const native = { ...nativeCell(), applicationPort: inngest.workerPort };

      expect(() => parseJobCells(JSON.stringify([native, inngest]))).toThrow(/distinct/i);
    });

    it("rejects two cells bound to the same environment", () => {
      const first = nativeCell(0);
      const second = { ...nativeCell(1), environmentId: first.environmentId };

      expect(() => parseJobCells(JSON.stringify([first, second]))).toThrow(/distinct/i);
    });

    it("rejects a native application port that collides with a reserved owner listener", () => {
      const cell = nativeCell();

      expect(() => parseJobCells(JSON.stringify([cell]), [cell.applicationPort])).toThrow(
        /distinct/i,
      );
    });

    it("rejects malformed JSON", () => {
      expect(() => parseJobCells("not-json")).toThrow(/invalid local job cell json/i);
    });
  });

  describe("jobCellsFromEnvironment", () => {
    it("maps every legacy GODSEYE_INNGEST_CELLS entry to the inngest engine", () => {
      const legacy = inngestCell();

      const cells = jobCellsFromEnvironment(
        { GODSEYE_INNGEST_CELLS: JSON.stringify([legacy]) },
        [],
      );

      expect(cells).toEqual([{ ...legacy, engine: "inngest" }]);
    });

    it("reads per-cell engines from GODSEYE_JOB_CELLS", () => {
      const cell = nativeCell();

      const cells = jobCellsFromEnvironment({ GODSEYE_JOB_CELLS: JSON.stringify([cell]) }, []);

      expect(cells).toEqual([cell]);
    });

    it("refuses an environment that sets both cell variables", () => {
      const env = {
        GODSEYE_JOB_CELLS: JSON.stringify([nativeCell()]),
        GODSEYE_INNGEST_CELLS: JSON.stringify([inngestCell()]),
      };

      expect(() => jobCellsFromEnvironment(env, [])).toThrow(/exactly one/i);
    });

    it("returns no cells when neither variable is set", () => {
      expect(jobCellsFromEnvironment({}, [])).toEqual([]);
    });
  });

  describe("loadConfiguration", () => {
    it("exposes native cells in jobCells and keeps them out of inngestCells", () => {
      const cell = nativeCell();

      const configuration = loadConfiguration({
        GODSEYE_MODE: "local",
        GODSEYE_JOB_CELLS: JSON.stringify([cell]),
      });

      expect(configuration.jobCells).toEqual([cell]);
      expect(configuration.inngestCells).toEqual([]);
    });

    it("exposes the Inngest subset of mixed cells in inngestCells", () => {
      const native = nativeCell();
      const inngest = { ...inngestCell(), engine: "inngest" as const };

      const configuration = loadConfiguration({
        GODSEYE_MODE: "local",
        GODSEYE_JOB_CELLS: JSON.stringify([native, inngest]),
      });

      expect(configuration.inngestCells).toEqual([inngest]);
    });

    it("refuses fixture handlers alongside a native cell", () => {
      const env = {
        GODSEYE_MODE: "local",
        GODSEYE_JOBS_LOCAL_FIXTURES: "enabled",
        GODSEYE_JOB_CELLS: JSON.stringify([nativeCell()]),
      };

      expect(() => loadConfiguration(env)).toThrow(/fixture/i);
    });

    it("refuses a native application port equal to the owner API port", () => {
      const cell = nativeCell();
      const env = {
        GODSEYE_MODE: "local",
        GODSEYE_API_PORT: String(cell.applicationPort),
        GODSEYE_JOB_CELLS: JSON.stringify([cell]),
      };

      expect(() => loadConfiguration(env)).toThrow();
    });
  });
});
