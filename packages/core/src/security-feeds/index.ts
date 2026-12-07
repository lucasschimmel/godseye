import type { SecurityFeeds } from "../security-ports.js";
import { fetchCertFr } from "./certfr.js";
import { FEED_DEFAULTS, FeedHttp } from "./http.js";
import { fetchNvd, NVD_SPACING_MS, RateGate } from "./nvd.js";
import { fetchAdvisory, queryAdvisories } from "./osv.js";
import { fetchEpss, fetchKev } from "./signals.js";

export { cvss3BaseScore } from "./cvss.js";
export { FEED_HOSTS } from "./http.js";

export interface SecurityFeedsOptions {
  fetch?: typeof fetch;
  now?: () => Date;
  /** Per-request budget, body included (default 20 s). */
  timeoutMs?: number;
  /** Default response cap (8 MiB); the KEV catalog uses its own 32 MiB cap. */
  maxBytes?: number;
  /** Optional NVD API key, sent only to services.nvd.nist.gov; relaxes the NVD spacing. */
  nvdApiKey?: string;
  /** Sleeper used by the NVD rate gate (injected in tests). */
  sleep?: (ms: number) => Promise<void>;
}

/** Network adapters plus per-run diagnostics that never contain remote text. */
export interface SecurityFeedsAdapter extends SecurityFeeds {
  diagnostics(): { certFrDetailFailures: number };
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Builds the bounded network side of the vulnerability knowledge plane. */
export function createSecurityFeeds(options: SecurityFeedsOptions = {}): SecurityFeedsAdapter {
  const now = options.now ?? (() => new Date());
  const http = new FeedHttp({
    fetch: options.fetch ?? globalThis.fetch,
    timeoutMs: options.timeoutMs ?? FEED_DEFAULTS.timeoutMs,
    maxBytes: options.maxBytes ?? FEED_DEFAULTS.maxBytes,
  });
  const apiKey = options.nvdApiKey?.trim() || undefined;
  const gate = new RateGate(
    apiKey ? NVD_SPACING_MS.withKey : NVD_SPACING_MS.anonymous,
    now,
    options.sleep ?? defaultSleep,
  );
  let certFrDetailFailures = 0;
  return {
    queryAdvisories: (components) => queryAdvisories(http, components),
    advisory: (id) => fetchAdvisory(http, id),
    kev: () => fetchKev(http),
    epss: (cveIds) => fetchEpss(http, cveIds),
    nvd: (cveId) => fetchNvd(http, cveId, { apiKey, now, gate }),
    certFr: async () => {
      const result = await fetchCertFr(http);
      certFrDetailFailures = result.detailFailures;
      return result.bulletins;
    },
    diagnostics: () => ({ certFrDetailFailures }),
  };
}
