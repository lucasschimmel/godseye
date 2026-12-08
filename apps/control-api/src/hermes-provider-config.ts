import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { AGENT_PROVIDERS, type AgentProviderName } from "@godseye/contracts";
import { z } from "zod";
import { Binding, createHermesProvider, type ManagedHermesProvider } from "./hermes-provider.js";
import {
  createSubscriptionCredentials,
  parseSubscriptionBindings,
} from "./hermes-subscription-credentials.js";
import { identityPaths } from "./identity/runtime.js";
import { readPrivateJson } from "./private-json.js";

/**
 * Rendered binding file of one provider: the configured OpenAI file itself, and siblings
 * `hermes-<provider>-bindings.json` for the others (OpenBao `bindings/hermes-<provider>`).
 */
export function hermesBindingsPath(openaiPath: string, provider: AgentProviderName) {
  return provider === "openai"
    ? openaiPath
    : join(dirname(openaiPath), `hermes-${provider}-bindings.json`);
}
/** Rendered OpenAI plan-usage file (OpenBao `bindings/hermes-openai-subscription`). */
export const hermesSubscriptionBindingsPath = (openaiPath: string) =>
  join(dirname(openaiPath), "hermes-openai-subscription-bindings.json");

/** Optional plan-usage credentials; the live rotated state lives in the control API state dir. */
function configuredSubscriptions(path: string, environment: NodeJS.ProcessEnv) {
  const file = hermesSubscriptionBindingsPath(path);
  if (!existsSync(file)) return undefined;
  const bindings = parseSubscriptionBindings(readPrivateJson(file));
  if (!bindings.length) return undefined;
  const { stateDir } = identityPaths(
    environment.GODSEYE_DATA_DIR ?? ".local/control",
    environment.GODSEYE_STATE_DIR,
  );
  return createSubscriptionCredentials({
    bindings,
    stateDirectory: join(stateDir, "hermes-subscriptions"),
  });
}

/** Optional private file configuration; never inherits a global provider key from the owner process. */
export function configuredHermesProvider(
  environment: NodeJS.ProcessEnv = process.env,
): ManagedHermesProvider | undefined {
  const path = environment.GODSEYE_HERMES_BINDINGS_FILE;
  if (!path) return undefined;
  // Each provider file is optional: a tmpfs-rendered file is absent while OpenBao is sealed or when
  // the owner bound no key for that provider, which leaves only that provider unavailable.
  const present = AGENT_PROVIDERS.map((provider) => ({
    provider,
    file: hermesBindingsPath(path, provider),
  })).filter(({ file }) => existsSync(file));
  if (!present.length && !existsSync(hermesSubscriptionBindingsPath(path))) return undefined;
  try {
    const subscriptions = configuredSubscriptions(path, environment);
    if (!present.length && !subscriptions) return undefined;
    const bindings = present.flatMap(({ provider, file }) =>
      z
        .array(Binding)
        .parse(readPrivateJson(file))
        .map((binding) => {
          if (binding.provider && binding.provider !== provider)
            throw new Error("Binding provider differs from its document");
          return { ...binding, provider };
        }),
    );
    return createHermesProvider({
      bindings,
      ...(subscriptions ? { subscriptions } : {}),
      distro:
        environment.GODSEYE_HERMES_WSL_DISTRO ?? environment.GODSEYE_PG_WSL_DISTRO ?? "Ubuntu",
    });
  } catch {
    // A JSON parse error can quote private input; only a fixed classification escapes.
    throw new Error("Private Hermes runtime configuration is unavailable or invalid");
  }
}
