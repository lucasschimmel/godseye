import type { SecurityFeed } from "@godseye/contracts";
import { FeedError } from "../security-ports.js";

/** Exact hosts the feeds may reach; anything else (or a redirect anywhere) is refused. */
export const FEED_HOSTS = [
  "api.osv.dev",
  "www.cisa.gov",
  "api.first.org",
  "services.nvd.nist.gov",
  "www.cert.ssi.gouv.fr",
] as const;
const ALLOWED_HOSTS: ReadonlySet<string> = new Set(FEED_HOSTS);

export const FEED_DEFAULTS = {
  timeoutMs: 20_000,
  maxBytes: 8 * 1024 * 1024,
  userAgent: "godseye-security-watch/1.0",
} as const;

export interface FeedRequest {
  method?: "GET" | "POST";
  body?: unknown;
  headers?: Record<string, string>;
  /** Response byte cap; defaults to the client's cap. */
  maxBytes?: number;
  /** Return null on 404 instead of failing. */
  allowNotFound?: boolean;
}

export interface FeedHttpOptions {
  fetch: typeof fetch;
  timeoutMs: number;
  maxBytes: number;
}

/** One guarded HTTPS client for every feed: host allowlist, no redirects, time and byte bounds. */
export class FeedHttp {
  constructor(private readonly options: FeedHttpOptions) {}

  /** Fetches and parses JSON; the result is untrusted and must be validated by the caller. */
  async json(feed: SecurityFeed, url: string, request: FeedRequest = {}): Promise<unknown> {
    const text = await this.text(feed, url, request);
    if (text === null) return null;
    try {
      return JSON.parse(text) as unknown;
    } catch (error) {
      if (error instanceof SyntaxError) throw new FeedError("FEED_INVALID", feed);
      throw error;
    }
  }

  /** Fetches a UTF-8 body; null only for a 404 when `allowNotFound` is set. */
  async text(feed: SecurityFeed, url: string, request: FeedRequest = {}): Promise<string | null> {
    const target = allowedUrl(feed, url);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.options.timeoutMs);
    try {
      const response = await this.send(target, request, controller.signal);
      const status = checkStatus(feed, response, request.allowNotFound === true);
      if (status === "not-found") {
        await discard(response.body);
        return null;
      }
      const bytes = await readCapped(feed, response, request.maxBytes ?? this.options.maxBytes);
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    } catch (error) {
      if (error instanceof FeedError) throw error;
      throw new FeedError(timedOut ? "TIMED_OUT" : "FEED_UNAVAILABLE", feed);
    } finally {
      clearTimeout(timer);
    }
  }

  private send(target: URL, request: FeedRequest, signal: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = {
      accept: "application/json, application/rss+xml;q=0.9, */*;q=0.5",
      "user-agent": FEED_DEFAULTS.userAgent,
      ...request.headers,
    };
    const init: RequestInit = {
      method: request.method ?? "GET",
      headers,
      redirect: "manual",
      signal,
    };
    if (request.body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(request.body);
    }
    return this.options.fetch(target.toString(), init);
  }
}

/** https only, exact allowlisted host, default port, no credentials. */
export function allowedUrl(feed: SecurityFeed, url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch (error) {
    if (error instanceof TypeError) throw new FeedError("SOURCE_BLOCKED", feed);
    throw error;
  }
  const blocked =
    parsed.protocol !== "https:" ||
    !ALLOWED_HOSTS.has(parsed.hostname) ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== "";
  if (blocked) throw new FeedError("SOURCE_BLOCKED", feed);
  return parsed;
}

function checkStatus(
  feed: SecurityFeed,
  response: Response,
  allowNotFound: boolean,
): "ok" | "not-found" {
  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400))
    throw new FeedError("SOURCE_BLOCKED", feed);
  if (response.status === 404 && allowNotFound) return "not-found";
  if (response.status < 200 || response.status >= 300)
    throw new FeedError("FEED_UNAVAILABLE", feed);
  return "ok";
}

/** Streams the body and stops as soon as it exceeds the cap (oversize is an invalid payload). */
async function readCapped(
  feed: SecurityFeed,
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await discard(response.body);
    throw new FeedError("FEED_INVALID", feed);
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await discard(reader);
      throw new FeedError("FEED_INVALID", feed);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Releases an unread body. Cancellation failures are irrelevant here: the request already has a
 * definitive outcome and the connection is torn down either way.
 */
async function discard(stream: { cancel(): Promise<void> } | null): Promise<void> {
  if (!stream) return;
  await stream.cancel().then(
    () => undefined,
    () => undefined,
  );
}
