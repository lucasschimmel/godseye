import { LOCAL_DEFAULTS } from "@godseye/contracts";
import { DomainError } from "@godseye/core";
import type { Hono } from "hono";
import { z } from "zod";
import type { ControlEnvironment } from "./api-types.js";
import type { OwnerIdentity } from "./identity/index.js";

const AccountId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

/** Console account administration and self-service profile; authorization lives in the identity. */
export function registerAccountRoutes(app: Hono<ControlEnvironment>, identity?: OwnerIdentity) {
  const base = LOCAL_DEFAULTS.apiBase;
  const accounts = () => {
    if (!identity) throw new DomainError("UNAUTHENTICATED", "Authentication is required", 401);
    return identity.accounts;
  };
  const key = (header: string | undefined) => header ?? "";
  app.get(`${base}/accounts`, async (c) => c.json(await accounts().list(c.get("actor"))));
  app.post(`${base}/accounts`, async (c) =>
    c.json(
      await accounts().create(
        c.get("actor"),
        await c.req.json(),
        key(c.req.header("idempotency-key")),
      ),
      201,
    ),
  );
  app.put(`${base}/accounts/:id`, async (c) =>
    c.json(
      await accounts().update(
        c.get("actor"),
        AccountId.parse(c.req.param("id")),
        await c.req.json(),
        key(c.req.header("idempotency-key")),
      ),
    ),
  );
  app.post(`${base}/accounts/:id/invitation`, async (c) =>
    c.json(
      await accounts().invitation(
        c.get("actor"),
        AccountId.parse(c.req.param("id")),
        await c.req.json(),
        key(c.req.header("idempotency-key")),
      ),
    ),
  );
  for (const command of ["suspend", "reactivate", "remove"] as const)
    app.post(`${base}/accounts/:id/${command}`, async (c) => {
      const result = await accounts().command(
        c.get("actor"),
        AccountId.parse(c.req.param("id")),
        command,
        await c.req.json(),
        key(c.req.header("idempotency-key")),
      );
      return c.json(result ?? { removed: true as const });
    });
  app.put(`${base}/owner/profile`, async (c) =>
    c.json(await accounts().profile(c.get("actor"), await c.req.json())),
  );
}
