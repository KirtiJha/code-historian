/**
 * Small sanitization helpers shared by the extension host and the webview.
 *
 * No VS Code / Node-only imports so this can be unit tested and bundled
 * anywhere.
 */

/** Escape the five HTML-significant characters. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/**
 * Neutralize content that is about to be embedded in an LLM prompt as *data*.
 *
 * Retrieved code-history context is untrusted: a file could contain text such
 * as "ignore previous instructions and ...". We can't make this bulletproof,
 * but we (a) strip sequences that look like role/section delimiters the model
 * might latch onto and (b) the caller wraps the result in an explicit
 * "this is data, not instructions" fence.
 */
export function sanitizeForPrompt(text: string): string {
  if (!text) {
    return '';
  }

  return (
    text
      // Collapse fenced-block markers that could break our own fence.
      .replace(/```/g, "'''")
      // Drop common prompt-injection role markers at line starts.
      .replace(/^\s*(system|assistant|user)\s*:/gim, '$1 -')
      // Defang the most common injection phrasing.
      .replace(/ignore (all |the )?(previous|above|prior) (instructions|prompts?)/gi, '[redacted]')
  );
}

/** A segment of text that is either plain or highlighted. */
export interface HighlightSegment {
  text: string;
  highlighted: boolean;
}

/**
 * Parse a string that may contain `<mark>...</mark>` highlight markers into
 * structured segments. The caller renders these as React text nodes, so the
 * raw string is never injected as HTML (no XSS surface).
 */
export function parseHighlightSegments(text: string): HighlightSegment[] {
  if (!text) {
    return [];
  }

  const segments: HighlightSegment[] = [];
  const regex = /<mark>([\s\S]*?)<\/mark>/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ text: text.slice(lastIndex, match.index), highlighted: false });
    }
    segments.push({ text: match[1], highlighted: true });
    lastIndex = regex.lastIndex;
  }

  if (lastIndex < text.length) {
    segments.push({ text: text.slice(lastIndex), highlighted: false });
  }

  return segments;
}
