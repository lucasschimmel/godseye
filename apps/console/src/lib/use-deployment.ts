import type { Overview } from "@godseye/contracts";
import { useQuery } from "@tanstack/react-query";
import { useOptionalOwner } from "@/components/owner-gate";
import { resource } from "./api";
import { type Deployment, describeDeployment } from "./deployment";

interface Health {
  mode: "local" | "server";
  serverConnected: boolean;
}

/**
 * Deployment mode from the shared, cached /overview query (same key as the dashboard). Member
 * accounts cannot read the platform overview, so they use the public health mode instead.
 */
export function useDeployment(): Deployment {
  const platform = useOptionalOwner()?.access.platform ?? true;
  const overview = useQuery({
    ...resource<Overview>("overview", "/overview"),
    enabled: platform,
  });
  const health = useQuery({ ...resource<Health>("health", "/health"), enabled: !platform });
  if (platform) return describeDeployment(overview.data);
  return describeDeployment(
    health.data
      ? {
          mode: health.data.mode,
          qualification: { completed: 0, total: 0, serverConnected: health.data.serverConnected },
        }
      : undefined,
  );
}
