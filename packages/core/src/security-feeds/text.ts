/** Text bounds applied to every remote string we keep. */
export const TEXT_LIMITS = {
  summary: 2_000,
  details: 32_768,
  title: 400,
  label: 200,
  vector: 200,
  url: 2_048,
  excerptBytes: 4_096,
} as const;

// C0/C1 control characters except tab and newline.
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;

/** Removes control characters and bounds the string to `max` UTF-16 code units. */
export function clean(value: string, max: number): string {
  const text = value.replace(CONTROL, "");
  if (text.length <= max) return text;
  let end = max;
  // Never cut a surrogate pair in half.
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/** Bounds a string to `maxBytes` of UTF-8 without splitting a code point. */
export function truncateBytes(value: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(value).byteLength <= maxBytes) return value;
  let bytes = 0;
  let out = "";
  for (const char of value) {
    const size = encoder.encode(char).byteLength;
    if (bytes + size > maxBytes) break;
    bytes += size;
    out += char;
  }
  return out;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/** Decodes the five XML entities, `&nbsp;` and numeric references; anything else stays literal. */
export function decodeEntities(value: string): string {
  return value.replace(
    /&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]{2,8});/g,
    (whole, ref: string) => {
      if (ref.startsWith("#")) {
        const point =
          ref[1] === "x" ? Number.parseInt(ref.slice(2), 16) : Number.parseInt(ref.slice(1), 10);
        const valid = point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff);
        return valid ? String.fromCodePoint(point) : "";
      }
      return NAMED_ENTITIES[ref] ?? whole;
    },
  );
}

/** Turns an HTML fragment into collapsed plain text (tags dropped, entities decoded). */
export function plainText(html: string): string {
  const withoutBlocks = html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
  const withoutTags = withoutBlocks.replace(/<[^>]*>/g, " ");
  return decodeEntities(withoutTags).replace(/\s+/g, " ").trim();
}

const CVE_PATTERN = /CVE-\d{4}-\d{4,7}/g;

/** Distinct CVE ids mentioned in `text`, sorted. */
export function extractCves(text: string): string[] {
  return [...new Set(text.match(CVE_PATTERN) ?? [])].sort();
}
