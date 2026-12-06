import {
  AnnotateDossier,
  ArchiveCve,
  type CveDossierView,
  CveId,
  type DossierQuery,
  type FindingQuery,
  SECURITY_LIMITS,
  type SecurityAssetView,
  type SecurityFindingView,
  type SubmitInventoryInput,
  UpdateFinding,
  type UpdateFindingInput,
} from "@godseye/contracts";
import { type DatabaseAccess, type Store, schema } from "@godseye/store";
import { and, asc, desc, eq, inArray, type SQL, sql } from "drizzle-orm";
import type { z } from "zod";
import { DomainError, parseInput } from "./errors.js";
import { foundationState, recordRequest, requestFor } from "./foundation-data.js";
import { appendAudit, write } from "./journal.js";
import { type Actor, assertOwner } from "./policy.js";
import {
  assetView,
  findingView,
  findingViews,
  OPEN_STATUSES,
  selectFindings,
} from "./security-data.js";
import { appendEntry, bulletinView, dossierView } from "./security-dossier-data.js";
import { refreshDossier } from "./security-dossiers.js";
import { submitInventory } from "./security-inventory.js";
import { recordFeed, upsertAdvisories } from "./security-mirror.js";
import { FeedError, type SecurityFeeds, type SecurityKnowledge } from "./security-ports.js";
import * as queries from "./security-queries.js";
import {
  evaluateEverything,
  type RunContext,
  refreshBulletins,
  refreshSignals,
  syncAdvisories,
} from "./security-runs.js";
import { applyTriage } from "./security-triage.js";

export interface SecurityOptions {
  now: () => Date;
  /** Network side; without it matching uses stored advisories only and refreshes are refused. */
  feeds?: SecurityFeeds | undefined;
}

/** Auto-archive uses the network for at most this many CVEs per run; the rest stay offline. */
const ONLINE_ARCHIVES_PER_RUN = 25;
const PRIORITY_ORDER = ["P1", "P2", "P3", "P4"] as const;

/**
 * Vulnerability knowledge plane: inventory snapshots, the local advisory mirror, deterministic
 * findings with computed priorities, bulletins and the durable CVE archive (dossiers). Owner
 * methods take an actor; `*System` methods serve the watch engine and Hermes grounding.
 */
export class SecurityEngine implements SecurityKnowledge {
  constructor(
    private readonly store: Store,
    private readonly options: SecurityOptions,
  ) {}
  private get now() {
    return this.options.now();
  }
  private context(): RunContext {
    if (!this.options.feeds)
      throw new DomainError("CAPABILITY_UNAVAILABLE", "Security feeds are not configured", 503);
    return { store: this.store, feeds: this.options.feeds, now: this.options.now };
  }
  private state() {
    return foundationState(this.store, { now: this.options.now });
  }

  // Inventory -------------------------------------------------------------------------------

  async submitInventorySystem(input: SubmitInventoryInput) {
    const result = await write(this.store, (tx) => submitInventory(tx, input, this.now));
    await this.archiveMany(result.evaluation?.cves ?? [], false);
    return { assetId: result.asset.id, changed: result.changed };
  }

  async submitInventory(
    actor: Actor,
    input: SubmitInventoryInput,
    key: string,
  ): Promise<SecurityAssetView> {
    assertOwner(actor);
    const kind = "security.inventory.submit";
    const outcome = await write(this.store, async (tx) => {
      const request = await requestFor(tx, actor, key, kind, input);
      if (request.existing) return { assetId: request.existing.resourceId, cves: [] };
      const result = await submitInventory(tx, input, this.now);
      await recordRequest(tx, this.state(), key, request.digest, result.asset.id, kind);
      await appendAudit(
        tx,
        actor,
        result.asset.projectId,
        "security.inventory.submitted",
        `Inventory for ${result.asset.key} (${result.changed ? "changed" : "unchanged"})`,
      );
      return { assetId: result.asset.id, cves: result.evaluation?.cves ?? [] };
    });
    await this.archiveMany(outcome.cves, false);
    const [asset] = await this.store.db
      .select()
      .from(schema.securityAssets)
      .where(eq(schema.securityAssets.id, outcome.assetId));
    if (!asset) throw new DomainError("NOT_FOUND", "Security asset not found", 404);
    return assetView(this.store.db, asset);
  }

  // Matching and feeds ------------------------------------------------------------------------

  async matchSystem() {
    if (this.options.feeds) await syncAdvisories(this.context());
    const result = await evaluateEverything(this.store, this.now);
    await this.archiveMany(result.cves, Boolean(this.options.feeds));
    return { opened: result.opened, fixed: result.fixed, reopened: result.reopened };
  }

  async refreshSignalsSystem() {
    return refreshSignals(this.context());
  }

  async refreshBulletinsSystem() {
    const result = await refreshBulletins(this.context());
    await this.archiveMany(result.matchingCves, true);
    return { added: result.added };
  }

  /** Stores advisories fetched elsewhere (tests, imports); matching stays explicit. */
  async importAdvisoriesSystem(advisories: Parameters<typeof upsertAdvisories>[1]) {
    return write(this.store, (tx) => upsertAdvisories(tx, advisories, this.now));
  }

  // Dossiers ----------------------------------------------------------------------------------

  private async archiveMany(cves: readonly string[], online: boolean) {
    let budget = online ? ONLINE_ARCHIVES_PER_RUN : 0;
    for (const cveId of cves) await this.archiveOne(cveId, budget-- > 0);
  }

  private async fetchSources(cveId: string) {
    const feeds = this.options.feeds;
    if (!feeds) return null;
    const attempt = async <T>(feed: "osv" | "nvd", work: () => Promise<T>) => {
      try {
        return await work();
      } catch (error) {
        if (!(error instanceof FeedError)) throw error;
        await recordFeed(this.store.db, feed, { ok: false, error: error.code }, this.now);
        return null;
      }
    };
    const advisory = await attempt("osv", () => feeds.advisory(cveId));
    if (advisory) {
      // A newly mirrored advisory is matched at once so the dossier's exposure is current.
      await this.importAdvisoriesSystem([advisory]);
      await evaluateEverything(this.store, this.now);
    }
    return attempt("nvd", () => feeds.nvd(cveId));
  }

  private async archiveOne(cveId: string, online: boolean): Promise<CveDossierView> {
    const nvd = online ? await this.fetchSources(cveId) : null;
    return write(this.store, (tx) => refreshDossier(tx, cveId, nvd, this.now));
  }

  async archiveSystem(cveId: string) {
    return this.archiveOne(parseInput(CveId, cveId), true);
  }

  async archive(actor: Actor, input: z.input<typeof ArchiveCve>, key: string) {
    assertOwner(actor);
    const data = parseInput(ArchiveCve, input);
    const kind = "security.dossier.archive";
    const replay = await write(this.store, async (tx) => {
      const request = await requestFor(tx, actor, key, kind, data);
      return request.existing ? dossierView(tx, request.existing.resourceId) : null;
    });
    if (replay) return replay;
    await this.archiveOne(data.cveId, true);
    return write(this.store, async (tx) => {
      const request = await requestFor(tx, actor, key, kind, data);
      if (!request.existing) {
        await recordRequest(tx, this.state(), key, request.digest, data.cveId, kind);
        await appendAudit(tx, actor, null, "security.dossier.archived", `Archived ${data.cveId}`);
      }
      return this.requireDossier(tx, data.cveId);
    });
  }

  private async requireDossier(db: DatabaseAccess, cveId: string) {
    const view = await dossierView(db, cveId);
    if (!view) throw new DomainError("NOT_FOUND", "CVE dossier not found", 404);
    return view;
  }

  async addAnalysisSystem(
    cveId: string,
    analysis: Parameters<SecurityKnowledge["addAnalysisSystem"]>[1],
  ) {
    const id = parseInput(CveId, cveId);
    if (Buffer.byteLength(analysis.text, "utf8") > SECURITY_LIMITS.dossierAnalysisBytes)
      throw new DomainError("ANALYSIS_TOO_LARGE", "The analysis exceeds 32 KiB", 413);
    if (!analysis.text.trim()) throw new DomainError("INVALID_INPUT", "The analysis is empty", 422);
    const exists = await dossierView(this.store.db, id);
    if (!exists) await this.archiveOne(id, false);
    return write(this.store, async (tx) => {
      await appendEntry(
        tx,
        { cveId: id, kind: "analysis", source: analysis.author, url: null, ...analysis },
        this.now,
        false,
      );
      await this.bump(tx, id);
      return this.requireDossier(tx, id);
    });
  }

  private async bump(db: DatabaseAccess, cveId: string) {
    await db
      .update(schema.securityDossiers)
      .set({ updatedAt: this.now, revision: sql`${schema.securityDossiers.revision} + 1` })
      .where(eq(schema.securityDossiers.cveId, cveId));
  }

  async annotate(actor: Actor, cveId: string, input: z.input<typeof AnnotateDossier>, key: string) {
    assertOwner(actor);
    const id = parseInput(CveId, cveId);
    const data = parseInput(AnnotateDossier, input);
    const kind = "security.dossier.annotate";
    return write(this.store, async (tx) => {
      const request = await requestFor(tx, actor, key, kind, { id, data });
      if (request.existing) return this.requireDossier(tx, id);
      const current = await this.requireDossier(tx, id);
      if (current.revision !== data.expectedRevision)
        throw new DomainError("REVISION_CONFLICT", "CVE dossier changed", 409);
      const entry = {
        cveId: id,
        kind: "analysis" as const,
        source: "owner",
        url: null,
        text: data.text,
      };
      await appendEntry(tx, entry, this.now, false);
      await this.bump(tx, id);
      await recordRequest(tx, this.state(), key, request.digest, id, kind);
      await appendAudit(tx, actor, null, "security.dossier.annotated", `Note on ${id}`);
      return this.requireDossier(tx, id);
    });
  }

  async dossier(actor: Actor, cveId: string) {
    assertOwner(actor);
    return this.requireDossier(this.store.db, parseInput(CveId, cveId));
  }

  async dossierSystem(cveId: string) {
    return dossierView(this.store.db, parseInput(CveId, cveId));
  }

  async dossiers(actor: Actor, query: z.input<typeof DossierQuery>) {
    assertOwner(actor);
    return queries.dossiersPage(this.store.db, query);
  }

  // Findings ----------------------------------------------------------------------------------

  async overview(actor: Actor) {
    assertOwner(actor);
    return queries.overview(this.store.db);
  }

  async findings(actor: Actor, query: z.input<typeof FindingQuery>) {
    assertOwner(actor);
    return queries.findingsPage(this.store.db, query);
  }

  async finding(actor: Actor, id: string): Promise<SecurityFindingView> {
    assertOwner(actor);
    const view = await findingView(this.store.db, id);
    if (!view) throw new DomainError("NOT_FOUND", "Security finding not found", 404);
    return view;
  }

  async updateFinding(actor: Actor, id: string, input: UpdateFindingInput, key: string) {
    assertOwner(actor);
    const data = parseInput(UpdateFinding, input);
    const kind = "security.finding.update";
    return write(this.store, async (tx) => {
      const request = await requestFor(tx, actor, key, kind, { id, data });
      if (!request.existing) {
        const [row] = await tx
          .select()
          .from(schema.securityFindings)
          .where(eq(schema.securityFindings.id, id));
        if (!row) throw new DomainError("NOT_FOUND", "Security finding not found", 404);
        await applyTriage(tx, row, data, this.now);
        await recordRequest(tx, this.state(), key, request.digest, id, kind);
        await appendAudit(
          tx,
          actor,
          null,
          "security.finding.updated",
          `Finding ${id} -> ${data.status}`,
        );
      }
      const view = await findingView(tx, id);
      if (!view) throw new DomainError("NOT_FOUND", "Security finding not found", 404);
      return view;
    });
  }

  async findingsSystem(filter: Parameters<SecurityKnowledge["findingsSystem"]>[0]) {
    const f = schema.securityFindings;
    const conditions: (SQL | undefined)[] = [
      filter.open === true ? inArray(f.status, [...OPEN_STATUSES]) : undefined,
      filter.open === false ? sql`${f.status} NOT IN ('new','triaged','fix_proposed')` : undefined,
      filter.minimumPriority
        ? inArray(
            f.priority,
            PRIORITY_ORDER.slice(0, PRIORITY_ORDER.indexOf(filter.minimumPriority) + 1),
          )
        : undefined,
      filter.cveId
        ? sql`${schema.securityAdvisories.cveIds} @> ${JSON.stringify([filter.cveId])}::jsonb`
        : undefined,
      filter.projectId ? eq(schema.securityAssets.projectId, filter.projectId) : undefined,
    ];
    const limit = Math.min(Math.max(1, filter.limit), 500);
    const rows = await selectFindings(this.store.db, and(...conditions), "priority", limit);
    return findingViews(this.store.db, rows);
  }

  /** Latest bulletins (CERT-FR, CISA), newest first; at most one page. */
  async bulletinsSystem(limit: number) {
    const b = schema.securityBulletins;
    const rows = await this.store.db
      .select()
      .from(b)
      .orderBy(desc(b.publishedAt), asc(b.id))
      .limit(Math.min(Math.max(1, Math.trunc(limit) || 1), SECURITY_LIMITS.pageSize));
    return rows.map(bulletinView);
  }

  async markNotifiedSystem(findingIds: readonly string[]) {
    const ids = findingIds.filter((id) => /^[0-9a-f-]{36}$/i.test(id));
    if (ids.length === 0) return;
    await this.store.db
      .update(schema.securityFindings)
      .set({ notifiedAt: this.now })
      .where(inArray(schema.securityFindings.id, ids));
  }
}
