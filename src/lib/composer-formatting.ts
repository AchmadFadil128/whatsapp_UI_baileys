export type FormatAction =
  | "bold"
  | "italic"
  | "strike"
  | "code"
  | "codeblock"
  | "quote"
  | "bullet"
  | "numbered";

export interface FormatResult {
  text: string;
  selectionStart: number;
  selectionEnd: number;
}

const INLINE_MARKER_MAP: Record<"bold" | "italic" | "strike" | "code", string> = {
  bold: "*",
  italic: "_",
  strike: "~",
  code: "`",
};

function clampRange(len: number, start: number, end: number): [number, number] {
  const s = Math.max(0, Math.min(len, start));
  const e = Math.max(s, Math.min(len, end));
  return [s, e];
}

function applyInlineWrap(
  text: string,
  start: number,
  end: number,
  marker: string
): FormatResult {
  const selected = text.slice(start, end);
  const mLen = marker.length;

  // Toggle unwrap if selection already starts and ends with marker
  if (
    selected.length >= mLen * 2 &&
    selected.startsWith(marker) &&
    selected.endsWith(marker)
  ) {
    const inner = selected.slice(mLen, selected.length - mLen);
    const nextText = text.slice(0, start) + inner + text.slice(end);
    return {
      text: nextText,
      selectionStart: start,
      selectionEnd: start + inner.length,
    };
  }

  // Toggle unwrap if surrounding chars immediately outside selection are the marker
  if (
    start >= mLen &&
    text.slice(start - mLen, start) === marker &&
    text.slice(end, end + mLen) === marker
  ) {
    const nextText =
      text.slice(0, start - mLen) + selected + text.slice(end + mLen);
    return {
      text: nextText,
      selectionStart: start - mLen,
      selectionEnd: end - mLen,
    };
  }

  const nextText =
    text.slice(0, start) + marker + selected + marker + text.slice(end);

  if (start === end) {
    // Place cursor inside the pair of markers
    return {
      text: nextText,
      selectionStart: start + mLen,
      selectionEnd: start + mLen,
    };
  }

  return {
    text: nextText,
    selectionStart: start + mLen,
    selectionEnd: end + mLen,
  };
}

function applyCodeBlock(text: string, start: number, end: number): FormatResult {
  const selected = text.slice(start, end);
  if (selected.startsWith("```\n") && selected.endsWith("\n```")) {
    const inner = selected.slice(4, selected.length - 4);
    return {
      text: text.slice(0, start) + inner + text.slice(end),
      selectionStart: start,
      selectionEnd: start + inner.length,
    };
  }

  const open = "```\n";
  const close = "\n```";
  const nextText = text.slice(0, start) + open + selected + close + text.slice(end);

  if (start === end) {
    return {
      text: nextText,
      selectionStart: start + open.length,
      selectionEnd: start + open.length,
    };
  }

  return {
    text: nextText,
    selectionStart: start + open.length,
    selectionEnd: end + open.length,
  };
}

function applyLinePrefix(
  text: string,
  start: number,
  end: number,
  mode: "quote" | "bullet" | "numbered"
): FormatResult {
  const lineStart = text.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
  const searchFrom = end > start && text[end - 1] === "\n" ? end - 1 : end;
  const rawLineEnd = text.indexOf("\n", searchFrom);
  const lineEnd = rawLineEnd === -1 ? text.length : rawLineEnd;

  const block = text.slice(lineStart, lineEnd);
  const lines = block.split("\n");

  const alreadyAllPrefixed = lines.every((line) => {
    if (mode === "quote") return line.startsWith("> ");
    if (mode === "bullet") return line.startsWith("- ") || line.startsWith("* ");
    return /^\d+\.\s/.test(line);
  });

  const nextLines = lines.map((line, index) => {
    if (alreadyAllPrefixed) {
      if (mode === "quote") return line.slice(2);
      if (mode === "bullet") return line.slice(2);
      return line.replace(/^\d+\.\s/, "");
    }
    if (mode === "quote") return `> ${line}`;
    if (mode === "bullet") return `- ${line}`;
    return `${index + 1}. ${line}`;
  });

  const replacement = nextLines.join("\n");
  const nextText = text.slice(0, lineStart) + replacement + text.slice(lineEnd);

  if (start === end) {
    const delta = replacement.length - block.length;
    const nextPos = Math.max(lineStart, start + delta);
    return {
      text: nextText,
      selectionStart: nextPos,
      selectionEnd: nextPos,
    };
  }

  return {
    text: nextText,
    selectionStart: lineStart,
    selectionEnd: lineStart + replacement.length,
  };
}

/**
 * Applies WhatsApp Markdown formatting to the active composer text and returns
 * updated text and selection range.
 */
export function applyWhatsAppFormat(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  action: FormatAction
): FormatResult {
  const [start, end] = clampRange(text.length, selectionStart, selectionEnd);

  switch (action) {
    case "bold":
    case "italic":
    case "strike":
    case "code":
      return applyInlineWrap(text, start, end, INLINE_MARKER_MAP[action]);
    case "codeblock":
      return applyCodeBlock(text, start, end);
    case "quote":
    case "bullet":
    case "numbered":
      return applyLinePrefix(text, start, end, action);
  }
}

/**
 * Detects whether text contains WhatsApp formatting syntax for live composer preview.
 */
export function hasWhatsAppFormatting(text: string): boolean {
  if (!text || text.trim().length === 0) return false;
  if (/```[\s\S]*```/.test(text)) return true;
  if (/(^|[\s(])\*[^*\n]+\*(?=$|[\s.,!?:;)])/m.test(text)) return true;
  if (/(^|[\s(])_[^_\n]+_(?=$|[\s.,!?:;)])/m.test(text)) return true;
  if (/(^|[\s(])~[^~\n]+~(?=$|[\s.,!?:;)])/m.test(text)) return true;
  if (/`[^`\n]+`/.test(text)) return true;
  if (/^(?:>\s|[-*]\s|\d+\.\s)/m.test(text)) return true;
  return false;
}
