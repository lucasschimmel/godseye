import { LOCAL_DEFAULTS } from "@godseye/contracts";
import type { PlatformBuildHistory, PlatformBuilds, PlatformBuildTriggers } from "@godseye/core";
import type { Hono } from "hono";
import type { ControlEnvironment } from "./api-types.js";

/**
 * Owner-only view of the platform's own Jenkins builds: the live list, one build's stages and
 * tests, the recorded trends and, with the separate trigger binding, an audited job start.
 */
export function registerPlatformBuildsRoutes(
  app: Hono<ControlEnvironment>,
  builds: PlatformBuilds,
  history: PlatformBuildHistory,
  triggers: PlatformBuildTriggers,
) {
  const base = `${LOCAL_DEFAULTS.apiBase}/infrastructure/jenkins`;
  app.get(base, async (c) => c.json(await builds.observe(c.get("actor"))));
  app.get(`${base}/insights`, async (c) => c.json(await history.insights(c.get("actor"))));
  app.get(`${base}/jobs/:job/builds/:number`, async (c) => {
    const raw = c.req.param("number");
    const number = /^[1-9]\d{0,8}$/.test(raw) ? Number(raw) : 0;
    return c.json(await builds.detail(c.get("actor"), c.req.param("job"), number));
  });
  app.post(`${base}/jobs/:job/builds`, async (c) =>
    c.json(
      await triggers.trigger(
        c.get("actor"),
        c.req.param("job"),
        await c.req.json(),
        c.req.header("idempotency-key") ?? "",
      ),
      202,
    ),
  );
}
