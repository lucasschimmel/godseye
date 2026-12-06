import type {
  AdmitInfrastructureInput,
  CellLifecycleRequestInput,
  DeclareInventoryInput,
  PrepareInfrastructureInput,
  SetAdmissionInput,
} from "@godseye/contracts";
import type { Store } from "@godseye/store";
import { AgentControlEngine } from "./agent-controls.js";
import { AgentEngine, type AgentOptions } from "./agents.js";
import {
  CellProvisioner,
  type CellRuntimeProvider,
  provisionClaimAllowed,
} from "./cell-provisioning.js";
import { CodingEngine, type CodingOptions } from "./coding.js";
import { DATABASE_ADAPTER_ID, DatabaseEngine, type DatabaseProvider } from "./database.js";
import { DatabaseRotationEngine, type DatabaseRotationProvider } from "./database-rotation.js";
import {
  DELIVERY_ADAPTER_ID,
  DeliveryEngine,
  type DeliveryProvider,
  type GithubSourceProvider,
} from "./delivery.js";
import { DomainError } from "./errors.js";
import type { FoundationOptions } from "./foundation-data.js";
import { FoundationEngine } from "./foundations.js";
import { IncidentEngine, type IncidentNotifier } from "./incidents.js";
import type { Finding } from "./incidents-state.js";
import { gateAdmission, setAdmission } from "./infra-admission.js";
import { transitionCell } from "./infra-cell-lifecycle.js";
import { LocalSystemCollector } from "./infra-collector.js";
import { executeInfrastructure, reconcileInfrastructure } from "./infra-execution.js";
import { infrastructureHeadroom } from "./infra-headroom.js";
import { defaultHeavyPolicy, type HeavyTaskPolicy, heavySlotFree } from "./infra-heavy.js";
import {
  declareInfrastructure,
  infrastructureOverview,
  refreshInfrastructure,
} from "./infra-inventory.js";
import {
  admitInfrastructure,
  prepareInfrastructure,
  releaseQueuedInfrastructure,
  reserveInfrastructure,
} from "./infra-preparation.js";
import type { InfrastructureCollector, InfrastructureProvider } from "./infra-provider.js";
import { fenceInfrastructure, stopInactiveInfrastructure } from "./infra-quarantine.js";
import { markInfrastructureUncertain, settleInfrastructure } from "./infra-settlement.js";
import { INFRA_ADAPTER_ID, type InfrastructureState } from "./infra-state.js";
import { JobEngine, type JobOptions } from "./jobs.js";
import {
  NotificationChannelEngine,
  type NotificationChannelOptions,
} from "./notification-channels.js";
import { ObservabilityEngine, type ObservabilityOptions } from "./observability.js";
import { OrchestrationEngine } from "./orchestration.js";
import type { Actor } from "./policy.js";
import { ProjectDomainEngine, type ProjectDomainOptions } from "./project-domains.js";
import { ProjectLifecycleEngine } from "./project-lifecycle.js";
import { RECOVERY_ADAPTER_ID, RecoveryEngine, type RecoveryProvider } from "./recovery.js";
import { SecurityEngine } from "./security.js";
import type { SecurityFeeds, SecurityKnowledge } from "./security-ports.js";
import { UsageEngine } from "./usage.js";
import { WatchEngine, type WatchOptions } from "./watches.js";

export interface InfrastructureOptions {
  observability?: Omit<ObservabilityOptions, "now" | "usageSummary">;
  foundationConsumer?: FoundationOptions["consumer"];
  now?: () => Date;
  collector?: InfrastructureCollector;
  provider?: InfrastructureProvider;
  leaseMs?: number;
  databaseProvider?: DatabaseProvider;
  cellRuntime?: CellRuntimeProvider;
  recoveryProvider?: RecoveryProvider;
  /** Optional host backup-schedule detector feeding E08 incidents (see `backupScheduleDetector`). */
  backupSchedule?: () => Promise<{
    findings: Finding[];
    coveredKinds: readonly never[];
    coveredKeys: string[];
  }>;
  /** Optional CI health detector (failed builds, offline agent, blocked queue) feeding incidents. */
  ciHealth?: () => Promise<{
    findings: Finding[];
    coveredKinds: readonly never[];
    coveredKeys: string[];
  }>;
  /** Private role-rotation provider; omitting it keeps rotation honestly unconfigured. */
  rotationProvider?: DatabaseRotationProvider;
  /** Optional external owner notifier; omitting it keeps incident delivery `unconfigured`. */
  incidentNotifier?: IncidentNotifier;
  /** Owner webhook channels; without `sealer` they report `unavailable` and nothing is delivered. */
  notifications?: Omit<NotificationChannelOptions, "now">;
  deliveryProvider?: DeliveryProvider;
  sourceProvider?: GithubSourceProvider;
  /** Explicit local fixtures; omitting them leaves the job engine honestly unconfigured. */
  jobs?: Partial<Omit<JobOptions, "now">>;
  agents?: AgentOptions;
  coding?: CodingOptions;
  /** Resolver, edge route publisher and public DNS target; omitting them leaves custom domains unconfigured. */
  domains?: Omit<ProjectDomainOptions, "now">;
  /** Overrides the bounded heavy-task class (tests and tuning); defaults come from the contracts. */
  heavyTasks?: Partial<HeavyTaskPolicy>;
  /** Watch engine seams (inventory collectors, fakes in tests); defaults read the store. */
  watches?: Partial<Omit<WatchOptions, "now" | "controls" | "agents" | "notifications">>;
  /** Advisory, KEV, EPSS, NVD and CERT-FR feeds; omitting them keeps matching offline. */
  securityFeeds?: SecurityFeeds;
}
/** Server-owned infrastructure boundary; the default has inventory/preparation and no execution authority. */
export class InfrastructureEngine {
  readonly observability: ObservabilityEngine;
  readonly usage: UsageEngine;
  readonly foundation: FoundationEngine;
  readonly database: DatabaseEngine;
  readonly cells: CellProvisioner;
  readonly recovery: RecoveryEngine;
  readonly rotation: DatabaseRotationEngine;
  readonly incidents: IncidentEngine;
  readonly notifications: NotificationChannelEngine;
  readonly delivery: DeliveryEngine;
  readonly jobs: JobEngine;
  readonly agents: AgentEngine;
  readonly coding: CodingEngine;
  readonly orchestration: OrchestrationEngine;
  readonly lifecycle: ProjectLifecycleEngine;
  readonly domains: ProjectDomainEngine;
  readonly controls: AgentControlEngine;
  readonly watches: WatchEngine;
  readonly security: SecurityEngine;
  private readonly state: InfrastructureState;
  private readonly heavy: HeavyTaskPolicy;
  constructor(store: Store, options: InfrastructureOptions = {}) {
    this.heavy = { ...defaultHeavyPolicy(), ...options.heavyTasks };
    const now = options.now ?? (() => new Date());
    const provider = options.provider;
    this.usage = new UsageEngine(store, { now });
    this.observability = new ObservabilityEngine(store, {
      ...options.observability,
      now,
      headroom: (actor) => this.headroom(actor),
      usageSummary: () => this.usage.summarySystem(),
    });
    this.database = new DatabaseEngine(store, { now, provider: options.databaseProvider });
    this.recovery = new RecoveryEngine(store, { now, provider: options.recoveryProvider });
    this.rotation = new DatabaseRotationEngine(store, { now, provider: options.rotationProvider });
    this.notifications = new NotificationChannelEngine(store, { ...options.notifications, now });
    this.incidents = new IncidentEngine(store, {
      now,
      notifier: options.incidentNotifier ?? this.notifications.notifier(),
      sources: {
        system: async () => {
          const [health, usage, schedule, ci] = await Promise.all([
            this.observability.systemFindings(),
            this.usage.systemFindings(),
            // A failing detector must not hide the others; it contributes nothing instead of "healthy".
            options.backupSchedule?.().catch(() => null) ?? null,
            options.ciHealth?.().catch(() => null) ?? null,
          ]);
          return {
            findings: [
              ...health.findings,
              ...usage.findings,
              ...(schedule?.findings ?? []),
              ...(ci?.findings ?? []),
            ],
            coveredKinds: [...health.coveredKinds, ...usage.coveredKinds],
            coveredKeys: [
              ...health.coveredKeys,
              ...usage.coveredKeys,
              ...(schedule?.coveredKeys ?? []),
              ...(ci?.coveredKeys ?? []),
            ],
          };
        },
        observability: async (actor) => {
          const [health, usage] = await Promise.all([
            this.observability.incidentFindings(actor),
            this.usage.systemFindings(),
          ]);
          return {
            findings: [...health.findings, ...usage.findings],
            coveredKinds: [...health.coveredKinds, ...usage.coveredKinds],
            coveredKeys: [...health.coveredKeys, ...usage.coveredKeys],
          };
        },
        backups: (actor) => this.recovery.backups(actor),
        rotations: (actor) => this.rotation.overview(actor),
      },
    });
    this.database.bindProtection(async () => ({
      ...(await this.recovery.protection()),
      rotation: await this.rotation.protection(),
    }));
    this.delivery = new DeliveryEngine(store, {
      now,
      provider: options.deliveryProvider,
      sourceProvider: options.sourceProvider,
    });
    this.jobs = new JobEngine(store, { ...options.jobs, now });
    this.cells = new CellProvisioner({
      store,
      now,
      database: this.database,
      jobs: this.jobs,
      application: (actor, input, key) => this.admit(actor, input, key),
      changeApplication: (actor, id, input, key) =>
        transitionCell(this.state, actor, id, input, key),
      runtime: options.cellRuntime,
    });
    this.controls = new AgentControlEngine(store, {
      now,
      stops: {
        agents: () => this.agents,
        coding: () => this.coding,
        watches: () => this.watches,
      },
    });
    this.agents = new AgentEngine(store, { ...options.agents, now, controls: this.controls });
    this.coding = new CodingEngine(store, { ...options.coding, now, controls: this.controls });
    this.orchestration = new OrchestrationEngine(store, now, this.controls);
    this.security = new SecurityEngine(store, { now, feeds: options.securityFeeds });
    this.watches = new WatchEngine(store, {
      knowledge: (): SecurityKnowledge => this.security,
      ...options.watches,
      now,
      controls: this.controls,
      agents: () => this.agents,
      notifications: () => this.notifications,
    });
    // Chat turns may ask for a read-only security or platform context pack (ADR-024).
    this.agents.bindGrounding({ security: this.security, watches: this.watches });
    this.lifecycle = new ProjectLifecycleEngine(store, { now });
    this.domains = new ProjectDomainEngine(store, { ...options.domains, now });
    this.foundation = new FoundationEngine(store, {
      dispatchGate: async (tx, plan, runId) => {
        if (!(await this.usage.claimGate(tx, plan, runId)))
          throw new DomainError(
            "USAGE_BUDGET_HOLD",
            "Scoped accounting capacity prevents new dispatch",
            409,
          );
      },
      consumer: options.foundationConsumer,
      now,
      leaseMs: options.leaseMs,
      delegatedAuthority: async (tx, plan, phase, actor) =>
        (await this.orchestration.delegatedAuthority(tx, plan, phase, actor)) ||
        (await this.delivery.delegatedAuthority(tx, plan, phase, actor)) ||
        (await this.watches.delegatedAuthority(tx, plan, phase, actor)) ||
        this.jobs.delegatedAuthority(tx, plan, phase, actor),
      claimGate: async (tx, plan, runId) =>
        (await provisionClaimAllowed(tx, plan)) &&
        (await this.usage.claimGate(tx, plan, runId)) &&
        heavySlotFree(tx, this.heavy, plan.command, runId),
      requeueAdmission: (tx, plan, runId) => gateAdmission(this.heavy, tx, plan.command, runId),
      admission: async (tx, plan, runId, actor) => {
        await this.usage.reserve(tx, plan, runId);
        await this.orchestration.reserve(tx, plan);
        await gateAdmission(this.heavy, tx, plan.command, runId);
        await reserveInfrastructure(this.state, tx, plan, runId, actor);
        await this.database.reserve(tx, plan, runId, actor);
        await this.recovery.reserve(tx, plan, runId, actor);
        await this.delivery.reserve(tx, plan, runId, actor);
        await this.agents.reserve(tx, plan, runId);
        await this.coding.reserve(tx, plan, runId);
      },
      releaseQueued: async (tx, runId) => {
        await this.usage.releaseQueued(tx, runId);
        await releaseQueuedInfrastructure(this.state, tx, runId);
        await this.database.releaseQueued(tx, runId);
        await this.recovery.releaseQueued(tx, runId);
        await this.delivery.releaseQueued(tx, runId);
        await this.agents.releaseQueued(tx, runId);
        await this.coding.releaseQueued(tx, runId);
      },
      settlement: async (tx, runId, status, chargedMicros) => {
        await this.usage.settle(tx, runId, status, chargedMicros);
        await settleInfrastructure(this.state, tx, runId, status);
        await this.database.settlement(tx, runId, status);
        await this.recovery.settlement(tx, runId, status);
        await this.delivery.settlement(tx, runId, status);
        await this.agents.settlement(tx, runId, status);
        await this.coding.settlement(tx, runId, status);
      },
      uncertainty: async (tx, runId) => {
        await this.usage.settle(tx, runId, "unknown");
        await markInfrastructureUncertain(this.state, tx, runId);
        await this.database.uncertainty(tx, runId);
        await this.recovery.uncertainty(tx, runId);
        await this.delivery.uncertainty(tx, runId);
        await this.agents.uncertainty(tx, runId);
        await this.coding.uncertainty(tx, runId);
      },
      approvalPolicy: (input) =>
        [INFRA_ADAPTER_ID, DATABASE_ADAPTER_ID, RECOVERY_ADAPTER_ID, DELIVERY_ADAPTER_ID].includes(
          input.adapterId,
        ),
      adapters: [
        this.database.adapter,
        this.recovery.adapter,
        this.delivery.adapter,
        this.jobs.adapter,
        this.agents.adapter,
        this.coding.adapter,
        {
          id: INFRA_ADAPTER_ID,
          get qualified() {
            return provider?.qualified === true;
          },
          execute: (context) => executeInfrastructure(this.state, context),
          reconcile: (context) => reconcileInfrastructure(this.state, context),
          onFenced: (context) => fenceInfrastructure(this.state, context),
        },
      ],
    });
    this.database.bind(this.foundation);
    this.recovery.bind(this.foundation);
    this.delivery.bind(this.foundation);
    this.jobs.bind(this.foundation);
    this.agents.bind(this.foundation);
    this.coding.bind(this.foundation);
    this.orchestration.bind(this.foundation, this.agents, this.coding);
    this.state = {
      store,
      now,
      collector: options.collector ?? new LocalSystemCollector(now),
      provider,
      foundation: this.foundation,
    };
  }
  overview(actor: Actor) {
    return infrastructureOverview(this.state, actor);
  }
  stopInactiveCells() {
    return stopInactiveInfrastructure(this.state);
  }
  headroom(actor: Actor) {
    return infrastructureHeadroom(this.state, this.heavy, actor);
  }
  setAdmission(actor: Actor, input: SetAdmissionInput, key: string) {
    return setAdmission(this.state, actor, input, key);
  }
  declareInventory(actor: Actor, input: DeclareInventoryInput, key: string) {
    return declareInfrastructure(this.state, actor, input, key);
  }
  refreshInventory(actor: Actor, input: { expectedRevision: number }, key: string) {
    return refreshInfrastructure(this.state, actor, input, key);
  }
  prepare(actor: Actor, input: PrepareInfrastructureInput, key: string) {
    return prepareInfrastructure(this.state, actor, input, key);
  }
  admit(actor: Actor, input: AdmitInfrastructureInput, key: string) {
    return admitInfrastructure(this.state, actor, input, key);
  }
  transitionCell(actor: Actor, id: string, input: CellLifecycleRequestInput, key: string) {
    return transitionCell(this.state, actor, id, input, key);
  }
}
export { LocalSystemCollector } from "./infra-collector.js";
export * from "./infra-docker-policy.js";
export * from "./infra-docker-provider.js";
export * from "./infra-docker-transport.js";
export * from "./infra-network.js";
export * from "./infra-policy.js";
export type * from "./infra-provider.js";
