/** Error code of a failed, never-allocated cell intent that the owner abandoned. */
export const CELL_ABANDONED = "ABANDONED";

/**
 * Whether a composed cell row keeps its environment out of ordinary job and backend authority.
 * Only a ready cell serves; an abandoned intent never allocated anything, so its environment is
 * free again. Any other state, including a released cell, stays held.
 */
export function cellHoldsEnvironment(row: { state: string; errorCode: string | null }): boolean {
  if (row.state === "ready") return false;
  return !(row.state === "released" && row.errorCode === CELL_ABANDONED);
}
