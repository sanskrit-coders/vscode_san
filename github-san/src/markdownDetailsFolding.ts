export interface DetailsFoldingRange {
  readonly start: number;
  readonly end: number;
}

export interface DetailsTagPosition {
  readonly line: number;
  readonly character: number;
}

interface FenceState {
  readonly char: '`' | '~';
  readonly length: number;
}

const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})/;
const DETAILS_TAG_RE = /<(\/)?details(?=\s|>)[^>]*>/gi;
const INLINE_CODE_RE = /(`+)([^`]*?)\1/g;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;

function forEachSanitizedDetailsTag(
  lines: readonly string[],
  onTag: (line: number, character: number, isClosing: boolean) => void,
): void {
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

    const sanitized = line
      .replace(INLINE_CODE_RE, (m) => ' '.repeat(m.length))
      .replace(HTML_COMMENT_RE, (m) => ' '.repeat(m.length));
    DETAILS_TAG_RE.lastIndex = 0;

    let match: RegExpExecArray | null;
    while ((match = DETAILS_TAG_RE.exec(sanitized)) !== null) {
      onTag(lineIdx, match.index, Boolean(match[1]));
    }
  }
}

/**
 * Computes 0-based line folding ranges for `<details>...</details>` blocks in
 * Markdown documents, including nested blocks and blocks with blank lines.
 * Ignores `<details>` tags inside fenced code blocks, inline code spans, and
 * single-line HTML comments.
 */
export function computeDetailsFoldingRanges(lines: readonly string[]): DetailsFoldingRange[] {
  const ranges: DetailsFoldingRange[] = [];
  const stack: number[] = [];

  forEachSanitizedDetailsTag(lines, (lineIdx, _character, isClosing) => {
    if (isClosing) {
      const start = stack.pop();
      if (start !== undefined && lineIdx > start) {
        ranges.push({ start, end: lineIdx });
      }
    } else {
      stack.push(lineIdx);
    }
  });

  ranges.sort((a, b) => a.start - b.start || b.end - a.end);
  return ranges;
}

/**
 * Finds 0-based positions of opening `<details>` tags in Markdown lines,
 * skipping fenced code blocks, inline code spans, and single-line comments.
 */
export function findDetailsTagPositions(lines: readonly string[]): DetailsTagPosition[] {
  const positions: DetailsTagPosition[] = [];
  forEachSanitizedDetailsTag(lines, (line, character, isClosing) => {
    if (!isClosing) {
      positions.push({ line, character });
    }
  });
  return positions;
}

/**
 * Finds the previous or next opening `<details>` tag relative to `current`.
 * When `current` is anywhere on a line containing a single `<details>` tag at
 * or before `current.character`, `prev` jumps to the preceding line's tag and
 * `next` jumps to the following line's tag.
 */
export function findAdjacentDetailsTag(
  lines: readonly string[],
  current: DetailsTagPosition,
  direction: 'prev' | 'next',
): DetailsTagPosition | null {
  const tags = findDetailsTagPositions(lines);
  if (tags.length === 0) {
    return null;
  }

  if (direction === 'next') {
    for (const tag of tags) {
      if (tag.line > current.line) {
        return tag;
      }
      if (tag.line === current.line && tag.character > current.character) {
        return tag;
      }
    }
    return null;
  }

  // direction === 'prev': skip the tag owning the cursor on the current line.
  let sameLineOwnerIdx = -1;
  for (let i = 0; i < tags.length; i++) {
    const tag = tags[i];
    if (tag.line === current.line && tag.character <= current.character) {
      sameLineOwnerIdx = i;
    }
  }
  if (sameLineOwnerIdx > 0) {
    return tags[sameLineOwnerIdx - 1];
  }

  for (let i = tags.length - 1; i >= 0; i--) {
    if (tags[i].line < current.line) {
      return tags[i];
    }
  }
  return null;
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
