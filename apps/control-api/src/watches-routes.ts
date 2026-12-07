import {
  CreateWatch,
  HttpId,
  LOCAL_DEFAULTS,
  RunWatch,
  UpdateAgentControls,
  UpdateWatch,
  WatchRunQuery,
} from "@godseye/contracts";
import { DomainError, type InfrastructureEngine } from "@godseye/core";
import type { Hono } from "hono";
import type { ControlEnvironment } from "./api-types.js";

/**
 * Owner watches (ADR-023) and the agent kill switch. Creating a watch, enabling a Hermes watch,
 * changing its profile, raising a budget and resuming after the kill switch need a fresh owner
 * passkey session; the engines enforce it.
 */
export function registerWatchRoutes(
  app: Hono<ControlEnvironment>,
  infrastructure?: InfrastructureEngine,
) {
  const base = LOCAL_DEFAULTS.apiBase;
  const engine = () => {
    if (!infrastructure)
      throw new DomainError("CAPABILITY_UNAVAILABLE", "Watches are unavailable", 503);
    return infrastructure;
  };
  const key = (c: { req: { header(name: string): string | undefined } }) =>
    c.req.header("idempotency-key") ?? "";
  app.get(`${base}/watches`, async (c) => c.json(await engine().watches.overview(c.get("actor"))));
  app.post(`${base}/watches`, async (c) =>
    c.json(
      await engine().watches.create(c.get("actor"), CreateWatch.parse(await c.req.json()), key(c)),
      201,
    ),
  );
  app.post(`${base}/watches/:id`, async (c) =>
    c.json(
      await engine().watches.update(
        c.get("actor"),
        HttpId.parse(c.req.param("id")),
        UpdateWatch.parse(await c.req.json()),
        key(c),
      ),
    ),
  );
  app.post(`${base}/watches/:id/run`, async (c) =>
    c.json(
      await engine().watches.runNow(
        c.get("actor"),
        HttpId.parse(c.req.param("id")),
        RunWatch.parse(await c.req.json()),
        key(c),
      ),
      202,
    ),
  );
  app.get(`${base}/watches/:id/runs`, async (c) =>
    c.json(
      await engine().watches.runs(
        c.get("actor"),
        HttpId.parse(c.req.param("id")),
        WatchRunQuery.parse(c.req.query()),
      ),
    ),
  );
  app.post(`${base}/agents/controls`, async (c) =>
    c.json(
      await engine().controls.update(
        c.get("actor"),
        UpdateAgentControls.parse(await c.req.json()),
        key(c),
      ),
    ),
  );
}
