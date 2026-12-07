import { readFileSync } from "node:fs";

/** Hand-written, trimmed real-format samples of each public feed. */
export function fixture(name: string): string {
  return readFileSync(new URL(`./${name}`, import.meta.url), "utf8");
}

export interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  redirect: RequestRedirect | undefined;
}

type Route = (call: RecordedCall, signal: AbortSignal | undefined) => Response | Promise<Response>;

/** A fetch double that serves routes by exact URL and records every call; no network. */
export function fakeFetch(routes: Record<string, Route>) {
  const calls: RecordedCall[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : input.toString();
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    const call = { url, method: init?.method ?? "GET", headers, body, redirect: init?.redirect };
    calls.push(call);
    const route = routes[url];
    if (!route) return new Response("not found", { status: 404 });
    return route(call, init?.signal ?? undefined);
  };
  return { fetch: fetch as typeof globalThis.fetch, calls };
}

export const json = (value: unknown, status = 200) =>
  new Response(typeof value === "string" ? value : JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
export const xml = (text: string) =>
  new Response(text, { status: 200, headers: { "content-type": "application/rss+xml" } });

/** Never answers; rejects when the client aborts. */
export const hang: Route = (_call, signal) =>
  new Promise<Response>((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  });
