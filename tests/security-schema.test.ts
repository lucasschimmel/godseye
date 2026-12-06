import { openStore, type Store } from "@godseye/store";
import { agentControls, securityFeedState, watchDefinitions } from "@godseye/store/schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

describe("security knowledge and watch migrations", () => {
  let store: Store;
  beforeEach(async () => {
    store = await openStore();
  });
  afterEach(async () => {
    await store.close();
  });

  it("creates the knowledge plane, watch tables and an unpaused kill switch", async () => {
    const [controls] = await store.db.select().from(agentControls);
    expect(controls).toMatchObject({ id: 1, paused: false, revision: 0 });
    expect(await store.db.select().from(watchDefinitions)).toEqual([]);
    expect(await store.db.select().from(securityFeedState)).toEqual([]);
  });

  it("refuses a waived finding without an expiry", async () => {
    await expect(
      store.db.execute(
        `INSERT INTO security_findings(id,asset_id,ecosystem,component,version,scope,advisory_id,priority,reasons,status,first_seen_at,last_seen_at,revision)
         VALUES(gen_random_uuid(),gen_random_uuid(),'npm','a','1.0.0','runtime','GHSA-xxxx','P1','[]','waived',now(),now(),1)`,
      ),
    ).rejects.toThrow();
  });
});
