/** Text helpers for prompts and replies. */

export const MAX_SPEC_MARKDOWN_CHARS = 24_000;
export const MAX_PROMPT_SPEC_CHARS = 8_000;

/** Every opening/closing tag pairing, shortest first per opening tag, so quoted tags cannot hide the block. */
function taggedSpans(raw: string, tagName: string): string[] {
  const closings = [...raw.matchAll(new RegExp(`</${tagName}>`, "gi"))].map((m) => m.index);
  return [...raw.matchAll(new RegExp(`<${tagName}>`, "gi"))].flatMap((m) => {
    const start = m.index + m[0].length;
    return closings.filter((end) => end > start).map((end) => raw.slice(start, end).trim());
  });
}

export function extractTaggedOrJson(raw: string, tagName: string): unknown | null {
  const tagRegex = new RegExp(`<${tagName}>([\\s\\S]*?)<\\/${tagName}>`, "i");
  const tagMatch = raw.match(tagRegex);
  const candidate = tagMatch?.[1]?.trim();

  const candidates: string[] = [];
  if (candidate) candidates.push(candidate);
  candidates.push(...taggedSpans(raw, tagName).filter((x) => x && x !== candidate));

  const fencedMatches = raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi);
  for (const m of fencedMatches) {
    if (m[1]?.trim()) candidates.push(m[1].trim());
  }

  for (const text of candidates) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      const start = text.indexOf("{");
      const end = text.lastIndexOf("}");
      if (start !== -1 && end > start) {
        try {
          return JSON.parse(text.slice(start, end + 1)) as unknown;
        } catch {
          // continue trying
        }
      }
    }
  }
  return null;
}

/** Cap specification markdown to a bounded character length with a truncation marker. */
export function capSpecMarkdown(markdown: string, maxChars = MAX_SPEC_MARKDOWN_CHARS): string {
  const trimmed = markdown.trim();
  if (!trimmed || maxChars <= 0) return "";
  if (trimmed.length <= maxChars) return trimmed;
  const suffix = "\n...[truncated]";
  if (maxChars <= suffix.length) {
    return trimmed.slice(0, maxChars);
  }
  return `${trimmed.slice(0, maxChars - suffix.length).trimEnd()}${suffix}`;
}
