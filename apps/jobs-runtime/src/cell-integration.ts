import { type JobDefinitionView, JobRun } from "@godseye/contracts";
import {
  type CellAdmission,
  type CellJobTransport,
  createInngestCell,
  createNativeCell,
} from "@godseye/core";
import { z } from "zod";
import { isNativeWorker, type WorkerSettings } from "./config.js";

/** One request to the supervisor broker; the broker re-checks scope, lifecycle and admission. */
export type BrokerCall = (method: string, payload: unknown) => Promise<unknown>;
export interface CellIntegration {
  transport: CellJobTransport;
  /** The signed Inngest SDK endpoint; absent for native cells, which serve no SDK listener. */
  app?: ReturnType<typeof createInngestCell>["app"];
}
const runs = (call: BrokerCall, method: string, value: unknown) =>
  call(method, value).then((raw) => z.array(JobRun).parse(raw));
const flag = (call: BrokerCall, method: string, value: unknown) =>
  call(method, value).then((raw) => z.boolean().parse(raw));

/** Foundation admission seen from a cell child: each method is a broker RPC, never direct access. */
export function brokerCellAdmission(call: BrokerCall): CellAdmission {
  return {
    ingestApplicationEvent: (_authority, event) => runs(call, "ingest", event),
    applicationEventAccepted: (_authority, event) => flag(call, "accepted", event),
    applicationEventSettled: (_authority, event) => flag(call, "settled", event),
  };
}
/** Builds the cell's engine integration; a native cell admits events through the broker alone. */
export function buildCellIntegration(
  input: WorkerSettings,
  producerId: string,
  definitions: JobDefinitionView[],
  call: BrokerCall,
): CellIntegration {
  const authority = {
    projectId: input.cell.projectId,
    environmentId: input.cell.environmentId,
    producerId,
  };
  if (isNativeWorker(input))
    return createNativeCell({ authority, jobs: brokerCellAdmission(call) });
  return createInngestCell({
    id: `ge-${input.cell.environmentId}`,
    authority,
    baseUrl: `http://127.0.0.1:${input.cell.enginePort}`,
    sdkUrl: `http://127.0.0.1:${input.cell.workerPort}/api/inngest`,
    eventKey: input.eventKey,
    signingKey: input.signingKey,
    cronDefinitions: definitions,
    jobs: {
      ...brokerCellAdmission(call),
      applicationEventRuns: (_authority, event) => runs(call, "runs", event),
      triggerInngestCron: (_authority, definitionId, hash, eventId) =>
        call("cron", { definitionId, hash, eventId }).then((raw) => JobRun.parse(raw)),
    },
  });
}
