import type { InfrastructureOptions } from "@godseye/core";
import { type DomainTarget, ManagedDeliveryProvider } from "@godseye/core";
import { z } from "zod";
import { readPrivateJson, readPrivateText } from "../private-json.js";
import { JenkinsBuildBackend } from "./build-backend.js";
import { FileRouteStore } from "./caddy-routes.js";
import { execCommandRunner } from "./command-runner.js";
import { createDnsResolver } from "./dns-resolver.js";
import { DockerRuntime } from "./docker-runtime.js";
import { DOMAIN_ROUTE_SUFFIX } from "./domain-routes.js";
import { createGithubAppTransports, createGithubSourceProvider } from "./github-app-auth.js";
import { JenkinsClient } from "./jenkins-client.js";
import { SocketPreviewRuntime } from "./preview-runtime-helper.js";
import { deliveryQualificationReceipt } from "./qualification-receipt.js";
import { RegistryClient } from "./registry-client.js";
import { createTlsProbe } from "./tls-probe.js";
import { DockerJenkinsTransport } from "./transport.js";
import {
  applicationWorkerEnvironment,
  type WorkerEnvironmentSource,
} from "./worker-environment.js";

const Path = z.string().min(1).max(512);
const Host = z.string().regex(/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/);
const Origin = z.string().url().max(256);
const Github = z.object({ issuer: z.string().min(1).max(64), privateKeyPath: Path }).strict();
const Delivery = z
  .object({
    provider: z
      .object({
        providerId: z.string().regex(/^[a-z][a-z0-9.-]{1,63}$/),
        targetId: z.string().uuid(),
        version: z.string().min(1).max(100),
        generation: z.number().int().positive(),
        appDomain: Host,
      })
      .strict(),
    jenkins: z
      .object({
        baseUrl: Origin,
        user: z.string().min(1).max(64),
        tokenPath: Path,
        jobName: z.string().min(1).max(100),
      })
      .strict(),
    registry: z
      .object({
        baseUrl: Origin,
        repositoryPrefix: z.string().regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/),
        credentialsPath: Path.optional(),
      })
      .strict(),
    /** Where owners point custom names: a CNAME target and/or the public IPv4 of the edge. */
    domains: z
      .object({
        cnameTarget: Host,
        publicIpv4: z.array(z.ipv4()).min(1).max(4),
        publicIpv6: z.array(z.ipv6()).max(4).optional(),
        resolvers: z
          .array(z.union([z.ipv4(), z.ipv6()]))
          .max(4)
          .optional(),
      })
      .strict()
      .optional(),
    qualification: z
      .object({ path: Path, publicKeyPem: z.string().min(1).max(4096) })
      .strict()
      .optional(),
    runtime: z.union([
      z.object({ previewHelperSocket: z.literal("/run/godseye-delivery-preview.sock") }).strict(),
      z
        .object({
          caddyContainer: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/),
          routeDirectory: Path,
          containerPort: z.number().int().min(1024).max(65535).optional(),
        })
        .strict(),
    ]),
    /**
     * Opt-in: hand delivered containers the ADR-032 worker environment. Off by default because the
     * backend is not yet reachable from the internal environment network at the app host origin.
     */
    applicationJobWorkers: z.literal(true).optional(),
  })
  .strict();
const RegistryCredentials = z.object({ user: z.string(), password: z.string() }).strict();

export interface DeliveryWiring {
  /** Worker credential of an environment's running job cell; undefined without one. */
  jobWorkerToken?: (environmentId: string) => string | undefined;
}

/** The worker addresses its backend at the environment's app host, the origin the edge serves. */
function workerEnvironmentSource(
  enabled: boolean | undefined,
  appDomain: string,
  wiring: DeliveryWiring,
): WorkerEnvironmentSource | undefined {
  const token = wiring.jobWorkerToken;
  if (!enabled || !token) return undefined;
  return ({ projectId, environmentId }) =>
    applicationWorkerEnvironment({
      appUrl: `https://${environmentId}.${appDomain}`,
      projectId,
      environmentId,
      token: token(environmentId),
    });
}

export interface ConfiguredDelivery {
  sourceProvider?: ReturnType<typeof createGithubSourceProvider>;
  deliveryProvider?: ManagedDeliveryProvider;
  /** Present only when the binding declares `domains`; otherwise custom domains stay unconfigured. */
  domains?: NonNullable<InfrastructureOptions["domains"]>;
}
/**
 * Optional private adapters. Without GODSEYE_GITHUB_APP_BINDING / GODSEYE_DELIVERY_BINDING (absolute
 * paths to private files, rendered by OpenBao) the engine stays honestly unconfigured. The provider
 * never self-qualifies: qualification is `null` until an independent attestation is supplied.
 */
export function configuredDelivery(
  env: NodeJS.ProcessEnv,
  wiring: DeliveryWiring = {},
): ConfiguredDelivery {
  const result: ConfiguredDelivery = {};
  if (env.GODSEYE_GITHUB_APP_BINDING) {
    const binding = Github.parse(readPrivateJson(env.GODSEYE_GITHUB_APP_BINDING));
    result.sourceProvider = createGithubSourceProvider({
      issuer: binding.issuer,
      privateKeyPem: readPrivateText(binding.privateKeyPath),
    });
  }
  if (env.GODSEYE_DELIVERY_BINDING) {
    const binding = Delivery.parse(readPrivateJson(env.GODSEYE_DELIVERY_BINDING));
    const credentials = binding.registry.credentialsPath
      ? RegistryCredentials.parse(readPrivateJson(binding.registry.credentialsPath))
      : undefined;
    const registry = new RegistryClient({
      baseUrl: binding.registry.baseUrl,
      repositoryPrefix: binding.registry.repositoryPrefix,
      ...(credentials ? { basicAuth: credentials } : {}),
    });
    const jenkins = new JenkinsClient({
      baseUrl: binding.jenkins.baseUrl,
      user: binding.jenkins.user,
      apiToken: readPrivateText(binding.jenkins.tokenPath).trim(),
      jobName: binding.jenkins.jobName,
    });
    const direct = "routeDirectory" in binding.runtime ? binding.runtime : undefined;
    if (direct && env.GODSEYE_MODE === "server")
      throw new Error("Server delivery requires the preview runtime helper");
    const runtime = direct
      ? new DockerRuntime({
          registry,
          routes: new FileRouteStore(direct.routeDirectory),
          domainRoutes: new FileRouteStore(direct.routeDirectory, DOMAIN_ROUTE_SUFFIX),
          run: execCommandRunner,
          caddyContainer: direct.caddyContainer,
          appDomain: binding.provider.appDomain,
          ...(direct.containerPort ? { containerPort: direct.containerPort } : {}),
        })
      : new SocketPreviewRuntime("/run/godseye-delivery-preview.sock");
    if (binding.domains) {
      if (!(runtime instanceof DockerRuntime))
        throw new Error("Custom domain publication is outside the preview helper scope");
      const target: DomainTarget = {
        cname: binding.domains.cnameTarget,
        ipv4: binding.domains.publicIpv4,
        ...(binding.domains.publicIpv6 ? { ipv6: binding.domains.publicIpv6 } : {}),
        platformDomain: binding.provider.appDomain,
      };
      result.domains = {
        resolver: createDnsResolver(binding.domains.resolvers),
        probe: createTlsProbe(),
        target,
        publisher: {
          publish: ({ environmentId, hostnames }) =>
            runtime.publishDomains(environmentId, hostnames),
        },
      };
    }
    const { appDomain, ...provider } = binding.provider;
    result.deliveryProvider = new ManagedDeliveryProvider(
      { ...provider, previewDomain: appDomain },
      new DockerJenkinsTransport(
        new JenkinsBuildBackend(jenkins, registry),
        runtime,
        workerEnvironmentSource(binding.applicationJobWorkers, appDomain, wiring),
      ),
      binding.qualification &&
        deliveryQualificationReceipt(
          binding.qualification.publicKeyPem,
          binding.qualification.path,
        ),
    );
  }
  return result;
}

/**
 * GitHub transports for lockfile inventory (read-only token) and owner-approved pull requests
 * (separate write token). Absent without GODSEYE_GITHUB_APP_BINDING, keeping both unavailable.
 */
export function configuredGithubTransports(env: NodeJS.ProcessEnv) {
  if (!env.GODSEYE_GITHUB_APP_BINDING) return undefined;
  const binding = Github.parse(readPrivateJson(env.GODSEYE_GITHUB_APP_BINDING));
  return createGithubAppTransports({
    issuer: binding.issuer,
    privateKeyPem: readPrivateText(binding.privateKeyPath),
  });
}
