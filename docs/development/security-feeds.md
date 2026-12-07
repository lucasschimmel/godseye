# Security feeds

`packages/core/src/security-feeds/` holds the network side of the vulnerability knowledge plane
(ADR-022). `createSecurityFeeds(options)` returns an implementation of `SecurityFeeds`
(`packages/core/src/security-ports.ts`). It has no local side effects: storage, matching and
priorities belong to the knowledge engine and the watch engine.

```ts
createSecurityFeeds({
  fetch?,      // injected in tests; defaults to globalThis.fetch
  now?,        // clock for `fetchedAt` and NVD spacing
  timeoutMs?,  // per request, body included (default 20 s)
  maxBytes?,   // default response cap (8 MiB)
  nvdApiKey?,  // optional; sent only as the `apiKey` header to services.nvd.nist.gov
  sleep?,      // NVD rate-gate sleeper (injected in tests)
});
```

## Sources

| Method | Source | Endpoint | Suggested refresh |
|---|---|---|---|
| `queryAdvisories` | OSV | `POST https://api.osv.dev/v1/querybatch` (1000 queries per call, up to 10 pages per query) | Hourly, and on each inventory change |
| `advisory` | OSV | `GET https://api.osv.dev/v1/vulns/{id}` (404 returns null) | When a new id appears or `modified` changes |
| `kev` | CISA KEV | `GET https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json` (32 MiB cap) | Every 6 h |
| `epss` | FIRST EPSS | `GET https://api.first.org/data/v1/epss?cve=…` (100 ids per call) | Daily |
| `nvd` | NVD API 2.0 | `GET https://services.nvd.nist.gov/rest/json/cves/2.0?cveId=…` | Hourly and on demand (dossiers), rate-limited |
| `certFr` | CERT-FR | RSS `https://www.cert.ssi.gouv.fr/avis/feed/` and `/alerte/feed/`, plus `<bulletin>/json/` for at most 20 bulletins per call | Hourly |

Severity: the CVSS v3.x base score is computed locally from the vector with the FIRST v3.1
formula (v3.0 vectors use the v3.0 rounding). A v4-only advisory keeps its vector with a null
score. `severity.level` holds the level the source declares (GHSA `database_specific.severity`;
`MODERATE` maps to `medium`), so the engine can use it when no score is available.

NVD calls are serialized: they start at least 6 s apart without an API key (public limit is 5
requests per 30 s) and 0.6 s apart with a key.

`certFr()` returns at most 60 bulletins, newest first. CVE ids are taken from the title and
description first. When those name none, they come from the bulletin JSON. A failed JSON lookup
skips that bulletin's CVE ids only, and `diagnostics().certFrDetailFailures` counts the failures.

## Guarantees

- Exact host allowlist: `api.osv.dev`, `www.cisa.gov`, `api.first.org`,
  `services.nvd.nist.gov`, `www.cert.ssi.gouv.fr`. HTTPS only, default port, no credentials in
  URLs.
- `redirect: "manual"`: any 3xx response is refused, with no follow-up request.
- Every request has a timeout through an `AbortSignal`, and the body is read as a stream up to
  the byte cap.
- User-Agent: `godseye-security-watch/1.0`. It carries no personal or deployment data.
- Every payload is validated with zod. Unknown fields are dropped, and the fields we read are
  checked. Strings are bounded: summary 2000, details 32 768, NVD excerpt 4096 UTF-8 bytes. The
  RSS reader refuses any DTD or entity declaration and decodes only the XML entities, `&nbsp;`
  and numeric references.
- Remote text never appears in errors.

## Failure codes (`FeedError.code`)

| Code | Meaning |
|---|---|
| `FEED_UNAVAILABLE` | Network error, 5xx, 429 or another non-2xx status (except an allowed 404) |
| `FEED_INVALID` | Unparsable JSON or RSS, wrong shape, or a body over the byte cap |
| `SOURCE_BLOCKED` | URL outside the allowlist, or a redirect |
| `TIMED_OUT` | Request or body read exceeded `timeoutMs` |

## Privacy

`queryAdvisories` sends the package ecosystem, name and version of every non-`generic` inventory
component to OSV (Google). It never sends project names, asset keys, hosts or environment names.
This is a deliberate trade-off against plan §5.2, which prefers a local OSV mirror. The mirror can
replace this method later behind the same port. EPSS and NVD receive CVE ids only. KEV and CERT-FR
are plain downloads.

## Licenses and terms

- **OSV**: the aggregated data is published under CC-BY 4.0. Each source database keeps its own
  license (for example, GHSA is CC-BY 4.0). Keep attribution on displayed advisories.
- **CISA KEV**: a U.S. government work, in the public domain.
- **FIRST EPSS**: free to use under FIRST's EPSS usage terms. FIRST asks for attribution when
  EPSS scores are shown or redistributed.
- **NVD**: covered by the NVD API terms of use. Respect the rate limits, and show "This product
  uses the NVD API but is not endorsed or certified by the NVD." where NVD data is shown.
- **CERT-FR**: published under the Licence Ouverte / Open Licence (Etalab). Reuse is allowed if
  the source (CERT-FR) and the date are cited.
