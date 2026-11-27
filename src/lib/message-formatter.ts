/**
 * Pure WhatsApp Markdown, Link, and Mention parser.
 * Supports modern WhatsApp Desktop/Web formatting:
 * - Fenced code blocks: ```code```
 * - Inline code: `code`
 * - Bold: *text*
 * - Italic: _text_
 * - Strikethrough: ~text~
 * - Blockquotes: > text
 * - Bulleted lists: - item / * item
 * - Numbered lists: 1. item
 * - Clickable URLs: https://..., http://..., www....
 * - Mentions: @<digits>, @<digits>@lid, @<digits>@s.whatsapp.net, @all
 */

export type InlineNode =
  | { type: "text"; content: string }
  | { type: "bold"; children: InlineNode[] }
  | { type: "italic"; children: InlineNode[] }
  | { type: "strike"; children: InlineNode[] }
  | { type: "code"; content: string }
  | { type: "link"; href: string; label: string }
  | { type: "mention"; id: string; raw: string };

export type MessageBlock =
  | { type: "code_block"; content: string }
  | { type: "blockquote"; lines: InlineNode[][] }
  | { type: "bullet_list"; items: InlineNode[][] }
  | { type: "numbered_list"; start: number; items: InlineNode[][] }
  | { type: "paragraph"; lines: InlineNode[][] };

const OPEN_BOUNDARY_RE = /[\s(\[{'"*_~>/-]/;
const CLOSE_BOUNDARY_RE = /[\s)\]}'".,!?;:*_~/-]/;

const URL_RE =
  /(?:https?:\/\/[^\s<>]+|www\.[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+(?:\/[^\s<>]*)?)/g;

const MENTION_RE = /@(?:(\d{7,20})(?:@(?:s\.whatsapp\.net|lid))?|(all))\b/gi;

/**
 * Strips trailing sentence punctuation from a matched URL while keeping
 * balanced parentheses (e.g. Wikipedia links like https://en.wikipedia.org/wiki/Foo_(bar)).
 */
function trimUrlTrailingPunctuation(rawUrl: string): string {
  let url = rawUrl;
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (/[.,;:!?'"]/.test(last)) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ")" || last === "]" || last === "}") {
      const openChar = last === ")" ? "(" : last === "]" ? "[" : "{";
      const opens = (url.match(new RegExp(`\\${openChar}`, "g")) || []).length;
      const closes = (url.match(new RegExp(`\\${last}`, "g")) || []).length;
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return url;
}

/**
 * Ensures links only ever use safe http: or https: schemes.
 */
export function toSafeHref(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed) return null;
  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : /^www\./i.test(trimmed)
    ? `https://${trimmed}`
    : null;
  if (!withScheme) return null;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function findMatchingDelimiter(
  text: string,
  startIndex: number,
  marker: "*" | "_" | "~"
): number {
  // Character before opening marker must be start-of-string or boundary
  if (startIndex > 0 && !OPEN_BOUNDARY_RE.test(text[startIndex - 1])) {
    return -1;
  }

  // Character immediately after opening marker must exist, not be whitespace or same marker
  const firstInner = text[startIndex + 1];
  if (!firstInner || /\s/.test(firstInner) || firstInner === marker) {
    return -1;
  }

  for (let i = startIndex + 2; i < text.length; i++) {
    if (text[i] !== marker) continue;
    // Character before closing marker must not be whitespace
    if (/\s/.test(text[i - 1])) continue;
    // Character after closing marker must be end-of-string or boundary
    const nextChar = text[i + 1];
    if (nextChar !== undefined && !CLOSE_BOUNDARY_RE.test(nextChar)) continue;
    return i;
  }

  return -1;
}

type InlineToken =
  | { kind: "code"; start: number; end: number; content: string }
  | { kind: "link"; start: number; end: number; href: string; label: string }
  | { kind: "mention"; start: number; end: number; id: string; raw: string }
  | { kind: "delim"; start: number; end: number; marker: "*" | "_" | "~" };

function findNextInlineToken(
  text: string,
  fromIndex: number
): InlineToken | null {
  let best: InlineToken | null = null;

  const pickEarlier = (candidate: InlineToken) => {
    if (!best || candidate.start < best.start) {
      best = candidate;
    }
  };

  // 1. Inline code (`...`)
  const codeStart = text.indexOf("`", fromIndex);
  if (codeStart !== -1) {
    const codeEnd = text.indexOf("`", codeStart + 1);
    if (codeEnd > codeStart + 1) {
      pickEarlier({
        kind: "code",
        start: codeStart,
        end: codeEnd + 1,
        content: text.slice(codeStart + 1, codeEnd),
      });
    }
  }

  // 2. URLs
  URL_RE.lastIndex = fromIndex;
  let urlMatch: RegExpExecArray | null;
  while ((urlMatch = URL_RE.exec(text)) !== null) {
    const start = urlMatch.index;
    // Skip if preceded by alphanumeric or '@' (avoid matching domain part of emails)
    if (start > 0 && /[\w@]/.test(text[start - 1])) {
      continue;
    }
    const cleanLabel = trimUrlTrailingPunctuation(urlMatch[0]);
    const href = toSafeHref(cleanLabel);
    if (href && cleanLabel.length > 0) {
      pickEarlier({
        kind: "link",
        start,
        end: start + cleanLabel.length,
        href,
        label: cleanLabel,
      });
      break;
    }
  }

  // 3. Mentions (@<digits> or @all)
  MENTION_RE.lastIndex = fromIndex;
  let mentionMatch: RegExpExecArray | null;
  while ((mentionMatch = MENTION_RE.exec(text)) !== null) {
    const start = mentionMatch.index;
    // Do not match inside emails like user@12345678
    if (start > 0 && /[\w.%+-]/.test(text[start - 1])) {
      continue;
    }
    const id = mentionMatch[1] || mentionMatch[2]?.toLowerCase() || "";
    if (id) {
      pickEarlier({
        kind: "mention",
        start,
        end: start + mentionMatch[0].length,
        id,
        raw: mentionMatch[0],
      });
      break;
    }
  }

  // 4. Delimiters (*, _, ~)
  const limit = best ? (best as { start: number }).start : text.length;
  for (let i = fromIndex; i < limit; i++) {
    const ch = text[i];
    if (ch === "*" || ch === "_" || ch === "~") {
      const closeIdx = findMatchingDelimiter(text, i, ch);
      if (closeIdx !== -1) {
        pickEarlier({
          kind: "delim",
          start: i,
          end: closeIdx + 1,
          marker: ch,
        });
        break;
      }
    }
  }

  return best;
}

/**
 * Parses inline WhatsApp formatting, clickable links, and mentions inside a single line.
 */
export function parseInlineNodes(text: string, depth = 0): InlineNode[] {
  if (!text) return [];
  if (depth > 6) return [{ type: "text", content: text }];

  const nodes: InlineNode[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    const token = findNextInlineToken(text, cursor);
    if (!token) {
      nodes.push({ type: "text", content: text.slice(cursor) });
      break;
    }

    if (token.start > cursor) {
      nodes.push({ type: "text", content: text.slice(cursor, token.start) });
    }

    if (token.kind === "code") {
      nodes.push({ type: "code", content: token.content });
    } else if (token.kind === "link") {
      nodes.push({ type: "link", href: token.href, label: token.label });
    } else if (token.kind === "mention") {
      nodes.push({ type: "mention", id: token.id, raw: token.raw });
    } else if (token.kind === "delim") {
      const inner = text.slice(token.start + 1, token.end - 1);
      const children = parseInlineNodes(inner, depth + 1);
      const type =
        token.marker === "*"
          ? "bold"
          : token.marker === "_"
          ? "italic"
          : "strike";
      nodes.push({ type, children });
    }

    cursor = token.end;
  }

  return nodes;
}

/**
 * Parses a full WhatsApp message string into structured blocks (code blocks,
 * blockquotes, bulleted lists, numbered lists, and formatted paragraphs).
 */
export function parseMessageBlocks(text: string): MessageBlock[] {
  if (!text) return [];

  const blocks: MessageBlock[] = [];
  // Split out fenced ```...``` code blocks first
  const fenceRegex = /```([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  const pushNonCodeSegment = (segment: string) => {
    if (!segment) return;
    const rawLines = segment.split("\n");
    let i = 0;

    while (i < rawLines.length) {
      const line = rawLines[i];

      // Blockquote: starts with "> " (or just ">")
      const quoteMatch = line.match(/^>(?:\s+(.*)|)$/);
      if (quoteMatch) {
        const quoteLines: InlineNode[][] = [];
        while (i < rawLines.length) {
          const qm = rawLines[i].match(/^>(?:\s+(.*)|)$/);
          if (!qm) break;
          quoteLines.push(parseInlineNodes(qm[1] ?? ""));
          i++;
        }
        blocks.push({ type: "blockquote", lines: quoteLines });
        continue;
      }

      // Bulleted list: starts with "- " or "* "
      const bulletMatch = line.match(/^[-*]\s+(.+)$/);
      if (bulletMatch) {
        const items: InlineNode[][] = [];
        while (i < rawLines.length) {
          const bm = rawLines[i].match(/^[-*]\s+(.+)$/);
          if (!bm) break;
          items.push(parseInlineNodes(bm[1]));
          i++;
        }
        blocks.push({ type: "bullet_list", items });
        continue;
      }

      // Numbered list: starts with "1. "
      const numMatch = line.match(/^(\d+)\.\s+(.+)$/);
      if (numMatch) {
        const start = parseInt(numMatch[1], 10) || 1;
        const items: InlineNode[][] = [];
        while (i < rawLines.length) {
          const nm = rawLines[i].match(/^\d+\.\s+(.+)$/);
          if (!nm) break;
          items.push(parseInlineNodes(nm[1]));
          i++;
        }
        blocks.push({ type: "numbered_list", start, items });
        continue;
      }

      // Regular paragraph lines (group consecutive non-special lines)
      const paraLines: InlineNode[][] = [];
      while (i < rawLines.length) {
        const cur = rawLines[i];
        if (
          /^>(?:\s+.*|)$/.test(cur) ||
          /^[-*]\s+.+$/.test(cur) ||
          /^\d+\.\s+.+$/.test(cur)
        ) {
          break;
        }
        paraLines.push(parseInlineNodes(cur));
        i++;
      }
      if (paraLines.length > 0) {
        blocks.push({ type: "paragraph", lines: paraLines });
      }
    }
  };

  while ((match = fenceRegex.exec(text)) !== null) {
    let before = text.slice(lastIndex, match.index);
    // Strip a single newline directly before a fenced code block to avoid double spacing
    if (before.endsWith("\n")) {
      before = before.slice(0, -1);
    }
    if (before.length > 0) {
      pushNonCodeSegment(before);
    }

    // Trim leading/trailing single newline inside fenced block
    let codeContent = match[1];
    if (codeContent.startsWith("\n")) codeContent = codeContent.slice(1);
    if (codeContent.endsWith("\n")) codeContent = codeContent.slice(0, -1);
    blocks.push({ type: "code_block", content: codeContent });

    lastIndex = match.index + match[0].length;
    if (text[lastIndex] === "\n") {
      lastIndex++;
    }
  }

  if (lastIndex < text.length) {
    pushNonCodeSegment(text.slice(lastIndex));
  }

  return blocks;
}

/**
 * Replaces @<digits> / @<jid> mention tokens in plain strings (e.g. quoted preview or sidebar)
 * using a resolver callback.
 */
export function replaceMentionsWithNames(
  text: string,
  resolveName: (id: string) => string | undefined
): string {
  if (!text || !text.includes("@")) return text;
  return text.replace(
    /(^|[^\w.%+-])@(\d{7,20})(?:@(?:s\.whatsapp\.net|lid))?\b/g,
    (fullMatch, prefix: string, digits: string) => {
      const resolved = resolveName(digits);
      return resolved ? `${prefix}@${resolved}` : fullMatch;
    }
  );
}
