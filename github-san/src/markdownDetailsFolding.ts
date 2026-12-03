export interface DetailsFoldingRange {
  readonly start: number;
  readonly end: number;
}

interface FenceState {
  readonly char: '`' | '~';
  readonly length: number;
}

const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})/;
const DETAILS_TAG_RE = /<(\/)?details(?=\s|>)[^>]*>/gi;
const INLINE_CODE_RE = /(`+)([^`]*?)\1/g;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;

/**
 * Computes 0-based line folding ranges for `<details>...</details>` blocks in
 * Markdown documents, including nested blocks and blocks with blank lines.
 * Ignores `<details>` tags inside fenced code blocks, inline code spans, and
 * single-line HTML comments.
 */
export function computeDetailsFoldingRanges(lines: readonly string[]): DetailsFoldingRange[] {
  const ranges: DetailsFoldingRange[] = [];
  const stack: number[] = [];
  let fence: FenceState | null = null;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];

    if (fence) {
      if (isClosingFence(line, fence)) {
        fence = null;
      }
      continue;
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const char = marker[0] as '`' | '~';
      const rest = line.slice(fenceMatch.index + marker.length);
      // CommonMark: backtick info strings cannot contain backticks.
      if (char === '~' || !rest.includes('`')) {
        fence = { char, length: marker.length };
        continue;
      }
    }

    const sanitized = line.replace(INLINE_CODE_RE, ' ').replace(HTML_COMMENT_RE, ' ');
    DETAILS_TAG_RE.lastIndex = 0;

    let match: RegExpExecArray | null;
    while ((match = DETAILS_TAG_RE.exec(sanitized)) !== null) {
      const isClosing = Boolean(match[1]);
      if (isClosing) {
        const start = stack.pop();
        if (start !== undefined && lineIdx > start) {
          ranges.push({ start, end: lineIdx });
        }
      } else {
        stack.push(lineIdx);
      }
    }
  }

  ranges.sort((a, b) => a.start - b.start || b.end - a.end);
  return ranges;
}

function isClosingFence(line: string, fence: FenceState): boolean {
  const trimmed = line.trim();
  if (trimmed.length < fence.length) {
    return false;
  }
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== fence.char) {
      return false;
    }
  }
  return true;
}
