import {
  AnnotateDossier,
  ArchiveCve,
  CveId,
  DossierQuery,
  FindingQuery,
  HttpId,
  LOCAL_DEFAULTS,
  SubmitInventory,
  UpdateFinding,
} from "@godseye/contracts";
import { DomainError, type InfrastructureEngine } from "@godseye/core";
import type { Hono } from "hono";
import type { ControlEnvironment } from "./api-types.js";

export const SECURITY_INVENTORY_PATH = `${LOCAL_DEFAULTS.apiBase}/security/inventory`;
/** Route-specific request limit: a 20,000-component snapshot is about 2-3 MiB of JSON. */
export const SECURITY_INVENTORY_BODY_LIMIT_BYTES = 8 * 1024 * 1024;

/**
 * Vulnerability knowledge plane (owner API). `/security/inventory` is how host collectors and
 * Jenkins submit snapshots; findings are computed by the deterministic matcher, never posted.
 */
export function registerSecurityRoutes(
  app: Hono<ControlEnvironment>,
  infrastructure?: InfrastructureEngine,
) {
  const base = `${LOCAL_DEFAULTS.apiBase}/security`;
  const engine = () => {
    if (!infrastructure)
      throw new DomainError("CAPABILITY_UNAVAILABLE", "Security knowledge is unavailable", 503);
    return infrastructure.security;
  };
  const key = (c: { req: { header(name: string): string | undefined } }) =>
    c.req.header("idempotency-key") ?? "";
  app.get(base, async (c) => c.json(await engine().overview(c.get("actor"))));
  app.post(SECURITY_INVENTORY_PATH, async (c) =>
    c.json(
      await engine().submitInventory(
        c.get("actor"),
        SubmitInventory.parse(await c.req.json()),
        key(c),
      ),
    ),
  );
  app.get(`${base}/findings`, async (c) =>
    c.json(await engine().findings(c.get("actor"), FindingQuery.parse(c.req.query()))),
  );
  app.get(`${base}/findings/:id`, async (c) =>
    c.json(await engine().finding(c.get("actor"), HttpId.parse(c.req.param("id")))),
  );
  app.post(`${base}/findings/:id`, async (c) =>
    c.json(
      await engine().updateFinding(
        c.get("actor"),
        HttpId.parse(c.req.param("id")),
        UpdateFinding.parse(await c.req.json()),
        key(c),
      ),
    ),
  );
  app.get(`${base}/dossiers`, async (c) =>
    c.json(await engine().dossiers(c.get("actor"), DossierQuery.parse(c.req.query()))),
  );
  app.get(`${base}/dossiers/:id`, async (c) =>
    c.json(await engine().dossier(c.get("actor"), CveId.parse(c.req.param("id")))),
  );
  app.post(`${base}/dossiers`, async (c) =>
    c.json(await engine().archive(c.get("actor"), ArchiveCve.parse(await c.req.json()), key(c))),
  );
  app.post(`${base}/dossiers/:id/notes`, async (c) =>
    c.json(
      await engine().annotate(
        c.get("actor"),
        CveId.parse(c.req.param("id")),
        AnnotateDossier.parse(await c.req.json()),
        key(c),
      ),
    ),
  );
}
