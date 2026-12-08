import { decodeEntities } from "./text.js";

/** One RSS 2.0 `<item>`, as raw (already entity-decoded, CDATA-unwrapped) strings. */
export interface RssItem {
  title: string;
  link: string;
  pubDate: string;
  description: string;
  guid: string;
}

const MAX_ITEMS = 500;
const ITEM = /<item\b[^>]*>([\s\S]*?)<\/item\s*>/gi;

/**
 * Minimal RSS 2.0 reader. It never resolves DTDs or custom entities: a document declaring one is
 * refused (returns null) instead of being half-interpreted. Only the five XML entities and
 * numeric references are decoded.
 */
export function readRss(xml: string): RssItem[] | null {
  if (/<!(DOCTYPE|ENTITY)/i.test(xml)) return null;
  if (!/<rss\b[^>]*>/i.test(xml) || !/<channel\b[^>]*>/i.test(xml)) return null;
  const items: RssItem[] = [];
  for (const match of xml.matchAll(ITEM)) {
    if (items.length >= MAX_ITEMS) break;
    const body = match[1] ?? "";
    items.push({
      title: field(body, "title"),
      link: field(body, "link"),
      pubDate: field(body, "pubDate"),
      description: field(body, "description"),
      guid: field(body, "guid"),
    });
  }
  return items;
}

/** Text content of the first `<name>` child; CDATA sections are kept verbatim, the rest decoded. */
function field(body: string, name: string): string {
  const pattern = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}\\s*>`, "i");
  const raw = pattern.exec(body)?.[1];
  if (raw === undefined) return "";
  let out = "";
  let rest = raw;
  for (;;) {
    const start = rest.indexOf("<![CDATA[");
    if (start < 0) {
      out += decodeEntities(rest);
      break;
    }
    out += decodeEntities(rest.slice(0, start));
    const end = rest.indexOf("]]>", start + 9);
    if (end < 0) {
      out += rest.slice(start + 9);
      break;
    }
    out += rest.slice(start + 9, end);
    rest = rest.slice(end + 3);
  }
  return out.trim();
}
