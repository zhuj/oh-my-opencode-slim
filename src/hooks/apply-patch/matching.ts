import type {
  LineComparator,
  PatchChunk,
  RescueResult,
  SeekHit,
} from './types';

const UNICODE_MAP: Record<string, string> = {
  '\u00A0': ' ',
  '\u2010': '-',
  '\u2011': '-',
  '\u2012': '-',
  '\u2013': '-',
  '\u2014': '-',
  '\u2015': '-',
  '\u2018': "'",
  '\u2019': "'",
  '\u201A': "'",
  '\u201B': "'",
  '\u201C': '"',
  '\u201D': '"',
  '\u201E': '"',
  '\u201F': '"',
  '\u2026': '...',
};

export function normalizeUnicode(text: string, rescue = true): string {
  return text
    .normalize('NFC')
    .replace(
      rescue
        ? /[\u00A0\u2002-\u200A\u2010-\u2015\u2018-\u201F\u2026\u202F\u205F\u2212\u3000]/g
        : /[\u00A0\u2002-\u200A\u2010-\u2015\u2018-\u201F\u202F\u205F\u2212\u3000]/g,
      (char) => UNICODE_MAP[char] ?? (char === '\u2212' ? '-' : ' '),
    );
}

const normalizeRescue = (line: string) => normalizeUnicode(line.trim());
const MAX_LCS_CHUNK_LINES = 48;
const MAX_LCS_CANDIDATES = 64;

type NormalizeLine = (line: string) => string;
const LEVELS = [
  undefined,
  (line: string) => line.trimEnd(),
  (line: string) => line.trim(),
  (line: string) => normalizeUnicode(line.trim(), false),
] as const;

type NormalizedLines = { source: string[]; values: string[] };
const NORMALIZED_LINES = new WeakMap<
  string[],
  Map<NormalizeLine, NormalizedLines>
>();
const normalizeEdgeLine = (line: string) => normalizeUnicode(line.trimEnd());

function normalizedLines(
  lines: string[],
  norm: NormalizeLine,
  start = 0,
): string[] {
  let levels = NORMALIZED_LINES.get(lines);
  if (!levels) {
    levels = new Map();
    NORMALIZED_LINES.set(lines, levels);
  }
  let cached = levels.get(norm);
  if (!cached) {
    cached = { source: [], values: [] };
    levels.set(norm, cached);
  }
  // Callers splice and replace lines between chunks. Identity alone is unsafe;
  // validate the examined suffix, only re-normalizing changed contents.
  const length = lines.length;
  for (let index = start; index < length; index += 1) {
    const line = lines[index];
    if (cached.source[index] !== line) {
      cached.values[index] = norm(line);
      cached.source[index] = line;
    }
  }
  cached.source.length = length;
  cached.values.length = length;
  return cached.values;
}

// KMP preserves overlapping occurrences without re-scanning repeated prefixes.
function* patternHits(
  lines: string[],
  pattern: string[],
  start: number,
): Generator<number, void> {
  const fallback = Array<number>(pattern.length).fill(0);
  for (let index = 1, matched = 0; index < pattern.length; index += 1) {
    while (matched > 0 && pattern[index] !== pattern[matched]) {
      matched = fallback[matched - 1];
    }
    if (pattern[index] === pattern[matched]) matched += 1;
    fallback[index] = matched;
  }
  const length = lines.length;
  for (let index = start, matched = 0; index < length; index += 1) {
    const line = lines[index];
    while (matched > 0 && line !== pattern[matched]) {
      matched = fallback[matched - 1];
    }
    if (line === pattern[matched]) matched += 1;
    if (matched === pattern.length) {
      yield index - pattern.length + 1;
      matched = fallback[matched - 1];
    }
  }
}

// Native EOF only examines the final window. For other matches, scan once
// per priority level, preserving overlapping occurrences for rescue.
function* matchingIndices(
  lines: string[],
  pattern: string[],
  start: number,
  eof: boolean,
  norm?: NormalizeLine,
): Generator<number, void> {
  const last = lines.length - pattern.length;
  if (pattern.length === 0 || last < start) return;
  const normalizedPattern = norm ? pattern.map(norm) : pattern;
  const at = (index: number) =>
    normalizedPattern.every((expected, offset) => {
      const line = lines[index + offset];
      return (norm ? norm(line) : line) === expected;
    });
  if (eof) {
    if (at(last)) yield last;
    return;
  }
  // Preserve the native access and tolerant-comparison behavior on negative
  // starts; production cursors are always nonnegative.
  if (start < 0) {
    for (let index = start; index <= last; index += 1) {
      if (at(index)) yield index;
    }
    return;
  }
  const input = norm ? normalizedLines(lines, norm, start) : lines;
  yield* patternHits(input, normalizedPattern, start);
}

export function seekMatch(
  lines: string[],
  pattern: string[],
  start: number,
  eof = false,
): SeekHit | undefined {
  if (pattern.length === 0 || start > lines.length - pattern.length) {
    return undefined;
  }

  for (const norm of LEVELS) {
    const match = matchingIndices(lines, pattern, start, eof, norm).next();
    if (!match.done) return { index: match.value, exact: norm === undefined };
  }

  return undefined;
}

export function seekRescueMatch(
  lines: string[],
  pattern: string[],
  start: number,
  eof = false,
): number | 'ambiguous' | undefined {
  const matches = matchingIndices(lines, pattern, start, eof, normalizeRescue);
  const first = matches.next();
  if (first.done) return undefined;
  return matches.next().done ? first.value : 'ambiguous';
}

export function seek(
  lines: string[],
  pattern: string[],
  start: number,
  eof = false,
): number {
  return seekMatch(lines, pattern, start, eof)?.index ?? -1;
}

export function commonEdges(
  old_lines: string[],
  new_lines: string[],
  same: LineComparator = (a, b) => a === b,
): { prefixLength: number; suffixLength: number } {
  let prefixLength = 0;

  while (
    prefixLength < old_lines.length &&
    prefixLength < new_lines.length &&
    same(old_lines[prefixLength], new_lines[prefixLength])
  ) {
    prefixLength += 1;
  }

  let suffixLength = 0;

  while (
    old_lines.length - suffixLength - 1 >= prefixLength &&
    new_lines.length - suffixLength - 1 >= prefixLength &&
    same(
      old_lines[old_lines.length - suffixLength - 1],
      new_lines[new_lines.length - suffixLength - 1],
    )
  ) {
    suffixLength += 1;
  }

  return { prefixLength, suffixLength };
}

function isSubsequence(shorter: string[], longer: string[]): boolean {
  let index = 0;
  for (const line of longer) {
    if (line === shorter[index]) index++;
  }
  return index === shorter.length;
}

function nonSubstitutionIndices({
  old_lines,
  new_lines,
  context = [],
}: PatchChunk) {
  const indices: number[] = [];
  let oldStart = 0;
  let newStart = 0;
  // Each context pair separates independent edit intervals.
  for (const [oldEnd, newEnd] of [
    ...context,
    [old_lines.length, new_lines.length],
  ]) {
    const old = old_lines.slice(oldStart, oldEnd);
    const next = new_lines.slice(newStart, newEnd);
    const onlyInsertsOrDeletes =
      old.length <= next.length
        ? isSubsequence(old, next)
        : isSubsequence(next, old);
    if (onlyInsertsOrDeletes) {
      // A redundant -/+ pair cannot authorize overwriting an unrelated line.
      for (let index = oldStart; index < oldEnd; index++) indices.push(index);
    }
    oldStart = oldEnd + 1;
    newStart = newEnd + 1;
  }
  return indices;
}

export function rescueByPrefixSuffix(
  lines: string[],
  chunk: PatchChunk,
  start: number,
): RescueResult {
  const { old_lines, new_lines, context = [] } = chunk;
  let prefixLength = 0;
  while (
    context[prefixLength]?.[0] === prefixLength &&
    context[prefixLength]?.[1] === prefixLength
  )
    prefixLength++;
  let suffixLength = 0;
  for (let index = context.length - 1; index >= prefixLength; index--) {
    const [oldIndex, newIndex] = context[index];
    if (
      oldIndex !== old_lines.length - suffixLength - 1 ||
      newIndex !== new_lines.length - suffixLength - 1
    )
      break;
    suffixLength++;
  }

  const common = commonEdges(old_lines, new_lines);
  const leftLength = prefixLength || common.prefixLength;
  const rightLength = suffixLength || common.suffixLength;
  if (
    leftLength === 0 ||
    rightLength === 0 ||
    leftLength + rightLength > old_lines.length
  ) {
    return { kind: 'miss' };
  }

  // Only the unicode + trim-end level is safe for fuzzy edges. Full-trim
  // would bind stale patches across indentation depths.
  const first = Math.max(0, start);
  const remaining = lines.length - first;
  const last = first + remaining - old_lines.length;
  if (first > last) return { kind: 'miss' };

  const norm = normalizeEdgeLine;
  const rightOffset = old_lines.length - rightLength;
  const left = old_lines.slice(0, leftLength).map(norm);
  const right = old_lines.slice(rightOffset).map(norm);
  const normalized = normalizedLines(lines, norm, first);
  const required = context
    .map(([oldIndex]) => oldIndex)
    .concat(nonSubstitutionIndices(chunk))
    .filter((offset) => offset >= leftLength && offset < rightOffset)
    .map((offset) => ({ offset, line: norm(old_lines[offset]) }));

  // Equal-width windows fix the right offset. Merge ordered hit streams
  // without collecting candidates or rechecking long edges per window.
  const rightHits = patternHits(normalized, right, first + rightOffset);
  let rightHit = rightHits.next();
  let found: number | undefined;
  // Scattered required lines cannot use the contiguous matcher. Refuse to
  // guess when they would take more than linear work to establish uniqueness.
  let probes = 4 * remaining;
  windows: for (const index of patternHits(normalized, left, first)) {
    if (index > last) break;
    const target = index + rightOffset;
    while (!rightHit.done && rightHit.value < target)
      rightHit = rightHits.next();
    if (rightHit.done) break;
    if (rightHit.value !== target) continue;
    for (const { offset, line } of required) {
      if (probes-- === 0) return { kind: 'budget_exceeded' };
      if (normalized[index + offset] !== line) continue windows;
    }
    if (found !== undefined)
      return { kind: 'ambiguous', phase: 'prefix_suffix' };
    found = index;
  }
  if (found === undefined) return { kind: 'miss' };
  return {
    kind: 'match',
    edges: [prefixLength, suffixLength],
    hit: {
      start: found + prefixLength,
      del: old_lines.length - suffixLength - prefixLength,
      add: preserveContext(lines, found, new_lines, context).slice(
        prefixLength,
        new_lines.length - suffixLength,
      ),
    },
  };
}

export function preserveContext(
  lines: string[],
  start: number,
  inserted: string[],
  context: PatchChunk['context'],
): string[] {
  const result = [...inserted];
  for (const [oldIndex, newIndex] of context ?? []) {
    result[newIndex] = lines[start + oldIndex];
  }
  return result;
}

function score(a: string[], b: string[]): number {
  let previous = Array<number>(b.length + 1).fill(0);

  for (let i = 1; i <= a.length; i += 1) {
    const current = Array<number>(b.length + 1).fill(0);

    for (let j = 1; j <= b.length; j += 1) {
      current[j] =
        a[i - 1] === b[j - 1]
          ? previous[j - 1] + 1
          : Math.max(previous[j], current[j - 1]);
    }

    previous = current;
  }

  return previous[b.length];
}

function normalizeLcsLine(line: string): string {
  return normalizeUnicode(line).trim();
}

function countLcsUpperBound(a: string[], b: string[]): number {
  const counts = new Map<string, number>();

  for (const line of a) {
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }

  let shared = 0;
  for (const line of b) {
    const available = counts.get(line) ?? 0;
    if (available === 0) {
      continue;
    }

    shared += 1;
    if (available === 1) {
      counts.delete(line);
      continue;
    }

    counts.set(line, available - 1);
  }

  return shared;
}

function collectBorderAnchoredStarts(
  lines: string[],
  oldLines: string[],
  start: number,
): number[] {
  const candidates: number[] = [];
  const lastOffset = oldLines.length - 1;
  const firstLine = normalizeRescue(oldLines[0]);
  const lastLine = normalizeRescue(oldLines[lastOffset]);
  const maxStart = lines.length - oldLines.length;

  for (let index = start; index <= maxStart; index += 1) {
    if (
      normalizeRescue(lines[index]) === firstLine &&
      normalizeRescue(lines[index + lastOffset]) === lastLine
    ) {
      candidates.push(index);
      if (candidates.length > MAX_LCS_CANDIDATES) break;
    }
  }

  return candidates;
}

export function rescueByLcs(
  lines: string[],
  chunk: PatchChunk,
  start: number,
): RescueResult {
  const { old_lines, new_lines, context = [] } = chunk;
  if (old_lines.length === 0 || old_lines.length > MAX_LCS_CHUNK_LINES) {
    return { kind: 'miss' };
  }

  const needed = Math.ceil(old_lines.length * 0.7);
  const candidates = collectBorderAnchoredStarts(lines, old_lines, start);

  if (candidates.length === 0 || candidates.length > MAX_LCS_CANDIDATES) {
    return { kind: 'miss' };
  }

  let best: number | undefined;
  let bestScore = needed - 1;
  let tied = false;
  const normalizedOld = old_lines.map(normalizeLcsLine);
  const required = nonSubstitutionIndices(chunk);

  for (const index of candidates) {
    const window = lines
      .slice(index, index + old_lines.length)
      .map(normalizeLcsLine);
    if (
      required.some(
        (oldIndex) => window[oldIndex] !== normalizedOld[oldIndex],
      ) ||
      countLcsUpperBound(normalizedOld, window) < needed
    ) {
      continue;
    }

    const current = score(normalizedOld, window);

    if (current > bestScore) {
      bestScore = current;
      tied = false;
      best = index;
    } else if (current === bestScore) tied = true;
  }

  if (best === undefined) return { kind: 'miss' };
  if (tied) {
    return { kind: 'ambiguous', phase: 'lcs' };
  }
  // An LCS score locates a window, but cannot authorize moving context or
  // deleting a line that slid into an editable slot.
  if (
    context.some(
      ([oldIndex]) =>
        normalizeLcsLine(lines[best + oldIndex]) !== normalizedOld[oldIndex],
    )
  )
    return { kind: 'miss' };
  return {
    kind: 'match',
    hit: {
      start: best,
      del: old_lines.length,
      add: preserveContext(lines, best, new_lines, context),
    },
  };
}
