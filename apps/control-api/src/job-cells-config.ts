import { z } from "zod";
import { LocalInngestCell, parseInngestCells } from "./inngest-config.js";

const port = z.number().int().min(1024).max(65535);
/** A native cell needs only its application listener: no workflow server, keys or worker port. */
export const NativeJobCell = z
  .object({
    engine: z.literal("native"),
    projectId: z.string().uuid(),
    environmentId: z.string().uuid(),
    applicationPort: port,
  })
  .strict();
export type NativeJobCell = z.infer<typeof NativeJobCell>;
const InngestJobCell = LocalInngestCell.extend({ engine: z.literal("inngest") }).strict();
export type InngestJobCell = z.infer<typeof InngestJobCell>;
export type LocalJobCell = NativeJobCell | InngestJobCell;
const JobCellInput = z.union([NativeJobCell, InngestJobCell]);

export const isNativeCell = (cell: LocalJobCell): cell is NativeJobCell => cell.engine === "native";
export const isInngestCell = (cell: LocalJobCell): cell is InngestJobCell =>
  cell.engine === "inngest";

export function cellPorts(cell: LocalJobCell | LocalInngestCell): number[] {
  const {
    projectId: _project,
    environmentId: _environment,
    ...listeners
  }: Record<string, unknown> = cell;
  return Object.values(listeners).filter((value): value is number => typeof value === "number");
}
function parseJson(raw: string) {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new Error("Invalid local job cell JSON");
  }
}
/** Strict per-cell engine selection; each cell has exactly one engine and one calendar. */
export function parseJobCells(
  raw: string | undefined,
  reservedPorts: number[] = [],
): LocalJobCell[] {
  if (raw === undefined) return [];
  const cells = z.array(JobCellInput).max(20).parse(parseJson(raw));
  const ports = [...reservedPorts, ...cells.flatMap(cellPorts)];
  if (
    new Set(ports).size !== ports.length ||
    new Set(cells.map((cell) => cell.environmentId)).size !== cells.length
  )
    throw new Error("Local job cells require distinct listener ports and environment identities");
  return cells;
}
const ComposedCellInput = z.union([NativeJobCell, InngestJobCell, LocalInngestCell]);
/**
 * Composed (hosted) cells select their engine per entry. An entry without `engine` predates the
 * selection and stays an Inngest cell, so an existing private cells file keeps its behaviour.
 */
export function parseComposedCells(raw: string, reservedPorts: number[] = []): LocalJobCell[] {
  const cells = z
    .array(ComposedCellInput)
    .max(20)
    .parse(parseJson(raw))
    .map((cell): LocalJobCell => ("engine" in cell ? cell : { ...cell, engine: "inngest" }));
  return parseJobCells(JSON.stringify(cells), reservedPorts);
}
/**
 * `GODSEYE_JOB_CELLS` selects an engine per cell. The legacy `GODSEYE_INNGEST_CELLS` remains
 * accepted (every entry is an Inngest cell); setting both is ambiguous and refused.
 */
export function jobCellsFromEnvironment(
  env: Record<string, string | undefined>,
  reservedPorts: number[],
): LocalJobCell[] {
  if (env.GODSEYE_JOB_CELLS !== undefined && env.GODSEYE_INNGEST_CELLS !== undefined)
    throw new Error("Select exactly one of GODSEYE_JOB_CELLS and GODSEYE_INNGEST_CELLS");
  if (env.GODSEYE_JOB_CELLS !== undefined)
    return parseJobCells(env.GODSEYE_JOB_CELLS, reservedPorts);
  return parseInngestCells(env.GODSEYE_INNGEST_CELLS, reservedPorts).map((cell) => ({
    ...cell,
    engine: "inngest" as const,
  }));
}
