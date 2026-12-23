import { describe, expect, spyOn, test } from 'bun:test';

import {
  commonEdges,
  normalizeUnicode,
  rescueByLcs,
  rescueByPrefixSuffix,
  seekMatch,
  seekRescueMatch,
} from './matching';
import { locateChunk } from './resolution';
import type { PatchChunk } from './types';

describe('apply-patch/matching', () => {
  test.each([
    ['unicode + trim-end', 'console.log(“hola”);  ', 'console.log("hola");'],
    ['indentation', '  console.log("hola");', 'console.log("hola");'],
    [
      'curly + straight quotes',
      'const title = "it\'s ready";',
      'const title = “it’s ready”;',
    ],
  ])('seek matches %s', (_, fileLine, patchLine) => {
    expect(seekMatch([fileLine], [patchLine], 0)).toEqual({
      index: 0,
      exact: false,
    });
  });

  test('common edges do not absorb explicit typographic substitutions', () => {
    expect(
      commonEdges(['Wait...', 'old', 'end'], ['Wait…', 'new', 'end']),
    ).toEqual({
      prefixLength: 0,
      suffixLength: 1,
    });
  });

  test('rescueByPrefixSuffix rescues a stale block with multiline edges', () => {
    const result = rescueByPrefixSuffix(
      ['L1', 'x', 'L1', 'L2 “q”', 'stale', 'R1', 'R2', 'R1', 'y'],
      {
        old_lines: ['L1', 'L2 "q"', 'old', 'R1', 'R2'],
        new_lines: ['L1', 'L2 "q"', 'new-value', 'R1', 'R2'],
        context: [
          [0, 0],
          [1, 1],
          [3, 3],
          [4, 4],
        ],
      },
      0,
    );

    expect(result).toEqual({
      kind: 'match',
      edges: [2, 2],
      hit: {
        start: 4,
        del: 1,
        add: ['new-value'],
      },
    });
  });

  test('rescueByPrefixSuffix does not anchor on indentation-only edges', () => {
    const result = rescueByPrefixSuffix(
      ['  left', 'stale-value', 'right'],
      {
        old_lines: ['left', 'old-value', 'right'],
        new_lines: ['left', 'new-value', 'right'],
        context: [
          [0, 0],
          [2, 2],
        ],
      },
      0,
    );

    expect(result).toEqual({ kind: 'miss' });
  });

  test('rescueByPrefixSuffix marks ambiguity when multiple locations exist', () => {
    expect(
      rescueByPrefixSuffix(
        ['left', 'stale-one', 'right', 'gap', 'left', 'stale-two', 'right'],
        {
          old_lines: ['left', 'old', 'right'],
          new_lines: ['left', 'new', 'right'],
          context: [
            [0, 0],
            [2, 2],
          ],
        },
        0,
      ),
    ).toEqual({ kind: 'ambiguous', phase: 'prefix_suffix' });
  });

  test('rescueByPrefixSuffix preserves one-line unicode plus trim-end pairing', () => {
    expect(
      rescueByPrefixSuffix(
        ['left “x”', 'stale', 'right  '],
        {
          old_lines: ['left "x"', 'old', 'right'],
          new_lines: ['left "x"', 'new', 'right'],
          context: [
            [0, 0],
            [2, 2],
          ],
        },
        0,
      ),
    ).toEqual({
      kind: 'match',
      edges: [1, 1],
      hit: {
        start: 1,
        del: 1,
        add: ['new'],
      },
    });
  });

  test('rescueByPrefixSuffix keeps tolerant one-line ambiguity detection', () => {
    expect(
      rescueByPrefixSuffix(
        ['left', 'stale-one', 'right', 'left  ', 'stale-two', 'right'],
        {
          old_lines: ['left', 'old', 'right'],
          new_lines: ['left', 'new', 'right'],
          context: [
            [0, 0],
            [2, 2],
          ],
        },
        0,
      ),
    ).toEqual({ kind: 'ambiguous', phase: 'prefix_suffix' });
  });

  test('rescueByPrefixSuffix ignores one-line right hits before the left edge', () => {
    expect(
      rescueByPrefixSuffix(
        ['right', 'left', 'stale'],
        {
          old_lines: ['left', 'old', 'right'],
          new_lines: ['left', 'new', 'right'],
          context: [
            [0, 0],
            [2, 2],
          ],
        },
        0,
      ),
    ).toEqual({ kind: 'miss' });
  });

  test('rescueByLcs respects the start and finds a single candidate', () => {
    const result = rescueByLcs(
      [
        'head',
        'left',
        'stable-old',
        'keep',
        'right',
        'gap',
        'anchor',
        'left',
        'stale-old',
        'keep',
        'right',
        'tail',
      ],
      {
        old_lines: ['left', 'old', 'keep', 'right'],
        new_lines: ['left', 'new', 'keep', 'right'],
        context: [
          [0, 0],
          [2, 2],
          [3, 3],
        ],
      },
      5,
    );

    expect(result).toEqual({
      kind: 'match',
      hit: {
        start: 7,
        del: 4,
        add: ['left', 'new', 'keep', 'right'],
      },
    });
  });

  test('rescueByLcs marks ambiguity when two windows tie without common edges', () => {
    expect(
      rescueByLcs(
        ['head', 'alpha', 'beta', 'mid', 'alpha', 'beta', 'tail'],
        { old_lines: ['alpha', 'beta'], new_lines: ['ALPHA', 'BETA'] },
        0,
      ),
    ).toEqual({ kind: 'ambiguous', phase: 'lcs' });
  });

  test('rescueByLcs rejects windows with only one matching edge even when the score is high', () => {
    expect(
      rescueByLcs(
        ['a', 'a', 'a', 'a', 'b', 'c'],
        { old_lines: ['a', 'b', 'c', 'd'], new_lines: ['A', 'B', 'C', 'D'] },
        0,
      ),
    ).toEqual({ kind: 'miss' });
  });

  test('rescueByLcs prunes a disproportionate chunk even when it has compatible edges', () => {
    const oldLines = Array.from({ length: 49 }, (_, index) => `line-${index}`);
    const lines = [...oldLines];
    lines[24] = 'line-24-stale';

    expect(
      rescueByLcs(
        lines,
        {
          old_lines: oldLines,
          new_lines: oldLines.map((line, index) =>
            index === 24 ? 'line-24-new' : line,
          ),
        },
        0,
      ),
    ).toEqual({ kind: 'miss' });
  });

  test('rescueByLcs discards an implausible window before expensive scoring', () => {
    expect(
      rescueByLcs(
        ['left', 'noise-a', 'keep', 'noise-b', 'right'],
        {
          old_lines: ['left', 'old-a', 'old-b', 'old-c', 'right'],
          new_lines: ['left', 'new-a', 'new-b', 'new-c', 'right'],
        },
        0,
      ),
    ).toEqual({ kind: 'miss' });
  });
});

function seededRandom(seed: number): () => number {
  let state = seed % 2147483647;
  if (state <= 0) state += 2147483646;

  return () => {
    state = (state * 48271) % 2147483647;
    return state / 2147483647;
  };
}

/** Counts source reads, including cache validation but not cached comparisons. */
function countedLines(lines: string[]): {
  lines: string[];
  reads: () => number;
} {
  let reads = 0;

  const proxy = new Proxy(lines, {
    get(target, key, receiver) {
      if (typeof key === 'string' && (key === 'length' || /^\d+$/.test(key))) {
        reads += 1;
      }
      return Reflect.get(target, key, receiver);
    },
  });

  return { lines: proxy, reads: () => reads };
}

function countedSourceIndices(lines: string[]): {
  lines: string[];
  reads: () => number;
} {
  let reads = 0;
  return {
    lines: new Proxy(lines, {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads += 1;
        return Reflect.get(target, key, receiver);
      },
    }),
    reads: () => reads,
  };
}

describe('apply-patch/matching rescue cost guards', () => {
  test('seekMatch rejects starts beyond EOF without reading source indices', () => {
    const counted = countedSourceIndices(Array<string>(10000).fill('filler'));
    expect(seekMatch(counted.lines, ['missing'], 10001)).toBeUndefined();
    expect(counted.reads()).toBe(0);
  });

  test.each([false, true])(
    'seekMatch examines only the last line when required (EOF %s)',
    (eof) => {
      const lines = Array<string>(10000).fill('filler');
      lines[9999] = ' target ';
      const counted = countedSourceIndices(lines);
      const result = seekMatch(counted.lines, ['target'], eof ? 0 : 9999, eof);
      expect(result).toEqual({
        index: 9999,
        exact: false,
      });
      expect(counted.reads()).toBeLessThanOrEqual(3);
    },
  );

  test('suffix normalization validates mutations and newly examined prefixes', () => {
    const lines = ['prefix ', 'filler', 'tail '];
    expect(seekMatch(lines, ['tail'], 2)).toEqual({ index: 2, exact: false });
    expect(seekMatch(lines, ['prefix'], 0)).toEqual({
      index: 0,
      exact: false,
    });
    lines[2] = 'changed ';
    expect(seekMatch(lines, ['tail'], 2)).toBeUndefined();
    lines.splice(1, 1, 'inserted ', 'tail ');
    expect(seekMatch(lines, ['tail'], 2)).toEqual({ index: 2, exact: false });
    lines.length = 2;
    expect(seekMatch(lines, ['tail'], 2)).toBeUndefined();
    lines.push('updated ');
    expect(seekMatch(lines, ['updated'], 2)).toEqual({
      index: 2,
      exact: false,
    });
  });

  test('negative starts retain native exact, EOF and tolerant error behavior', () => {
    expect(seekMatch(['target'], ['target'], -1)).toEqual({
      index: 0,
      exact: true,
    });
    expect(seekMatch(['target '], ['target'], -1, true)).toEqual({
      index: 0,
      exact: false,
    });
    expect(() => seekMatch(['target '], ['target'], -1)).toThrow(TypeError);
    expect(seekMatch([], [], -1)).toBeUndefined();
    expect(() => seekMatch([], ['target'], -1)).toThrow(TypeError);
  });

  test('fixed-width rescue agrees with a nested scan of edges and interior context', () => {
    const random = seededRandom(0x5eed);
    const vocabulary = ['a', 'a ', 'b', '  b', '“c”', '"c"'];
    const pick = () => vocabulary[Math.floor(random() * vocabulary.length)];
    const norm = (line: string) => normalizeUnicode(line.trimEnd());

    for (let round = 0; round < 400; round += 1) {
      const left = Array.from({ length: 1 + (round % 3) }, pick);
      const right = Array.from({ length: 1 + (round % 2) }, pick);
      const interior = pick();
      const chunk: PatchChunk = {
        old_lines: [...left, 'old', interior, 'old', ...right],
        new_lines: [...left, 'new', interior, 'new', ...right],
        context: [
          ...left.map((_, index): [number, number] => [index, index]),
          [left.length + 1, left.length + 1],
          ...right.map((_, index): [number, number] => [
            left.length + 3 + index,
            left.length + 3 + index,
          ]),
        ],
      };
      const window = [...left, 'stale', `${interior}  `, 'stale', ...right];
      const lines = Array.from({ length: Math.floor(random() * 14) }, pick);
      if (round % 3 !== 0) lines.push(...window);
      if (round % 5 === 0) lines.push(...window);
      const start = round % (lines.length + 1);
      const candidates = [];
      for (let index = start; index <= lines.length - window.length; index++) {
        if (
          chunk.context?.every(
            ([offset]) =>
              norm(lines[index + offset]) === norm(chunk.old_lines[offset]),
          )
        )
          candidates.push(index);
      }

      if (candidates.length === 0) {
        expect(rescueByPrefixSuffix(lines, chunk, start)).toEqual({
          kind: 'miss',
        });
      } else if (candidates.length === 1) {
        expect(rescueByPrefixSuffix(lines, chunk, start)).toEqual({
          kind: 'match',
          edges: [left.length, right.length],
          hit: {
            start: candidates[0] + left.length,
            del: 3,
            add: ['new', lines[candidates[0] + left.length + 1], 'new'],
          },
        });
      } else {
        expect(rescueByPrefixSuffix(lines, chunk, start)).toEqual({
          kind: 'ambiguous',
          phase: 'prefix_suffix',
        });
      }
    }
  });

  test('fixed-width rescue preserves long edges without a size cap', () => {
    const left = Array<string>(2049).fill('}');
    const old_lines = [...left, 'old', 'tail'];
    const new_lines = [...left, 'fresh', 'tail'];
    expect(
      rescueByPrefixSuffix(
        [...left, 'stale', 'tail'],
        { old_lines, new_lines },
        0,
      ),
    ).toEqual({
      kind: 'match',
      edges: [0, 0],
      hit: { start: 0, del: old_lines.length, add: new_lines },
    });
  });

  test('fixed-width rescue preserves ambiguity with thousands of hits', () => {
    const lines = Array<string>(4000).fill('}');
    const chunk = {
      old_lines: ['}', 'old', '}'],
      new_lines: ['}', 'new', '}'],
    };
    expect(rescueByPrefixSuffix(lines, chunk, 0)).toEqual({
      kind: 'ambiguous',
      phase: 'prefix_suffix',
    });
  });

  test('fixed-width rescue declines a candidate when it cannot prove uniqueness within budget', () => {
    const interior = Array<string>(100).fill('}');
    const old_lines = ['}', 'old', ...interior, 'last-context', 'old', '}'];
    const new_lines = ['}', 'new', ...interior, 'last-context', 'new', '}'];
    const context = interior.map((_, index): [number, number] => [
      index + 2,
      index + 2,
    ]);
    context.push([102, 102]);
    const lines = Array<string>(4000).fill('}');
    lines[102] = 'last-context';
    const chunk = { old_lines, new_lines, context };
    expect(() => locateChunk(lines, 'file', chunk, 0)).toThrow(
      'Prefix/suffix rescue exceeded its comparison budget',
    );
  });

  test('ellipsis is rescue-only and overlapping matches are ambiguous unless EOF is requested', () => {
    const lines = ['Wait…', 'Wait…', 'Wait…'];
    const pattern = ['Wait...', 'Wait...'];
    expect(seekMatch(lines, pattern, 0)).toBeUndefined();
    expect(seekRescueMatch(lines, pattern, 0)).toBe('ambiguous');
    expect(seekRescueMatch(lines, pattern, 0, true)).toBe(1);
    expect(
      seekRescueMatch([...lines, 'tail'], pattern, 0, true),
    ).toBeUndefined();
  });

  test('seekMatch normalizes each file line once per level, not once per offset', () => {
    const lines = Array.from({ length: 2000 }, () => '}');
    const pattern = ['}', '}', '}', '}', '}', '}', '}', 'absent'];
    const counted = countedLines(lines);

    expect(seekMatch(counted.lines, pattern, 0)).toBeUndefined();
    // Exact scanning plus validation/normalization of three tolerant levels.
    expect(counted.reads()).toBeLessThanOrEqual(5 * 2002);

    const afterFirst = counted.reads();
    expect(seekMatch(counted.lines, pattern, 0)).toBeUndefined();
    expect(counted.reads() - afterFirst).toBeLessThanOrEqual(5 * 2002);
  });

  test('seekMatch reuses tolerant normalization after validating mutable contents', () => {
    const lines = Array.from({ length: 100 }, () => '  repeated  ');
    const trimEnd = spyOn(String.prototype, 'trimEnd');
    try {
      expect(seekMatch(lines, ['absent'], 0)).toBeUndefined();
      const first = trimEnd.mock.calls.length;
      expect(first).toBe(lines.length + 1);
      expect(seekMatch(lines, ['absent'], 0)).toBeUndefined();
      expect(trimEnd.mock.calls.length - first).toBe(1);
      lines[50] = 'absent  ';
      const beforeEdit = trimEnd.mock.calls.length;
      expect(seekMatch(lines, ['absent'], 0)).toEqual({
        index: 50,
        exact: false,
      });
      expect(trimEnd.mock.calls.length - beforeEdit).toBe(2);
    } finally {
      trimEnd.mockRestore();
    }
  });

  test('seekMatch agrees with native-style nested scanning for every level and EOF', () => {
    const norms = [
      (line: string) => line,
      (line: string) => line.trimEnd(),
      (line: string) => line.trim(),
      (line: string) => normalizeUnicode(line.trim(), false),
    ];
    const random = seededRandom(0xbeef);
    const vocabulary = [
      'a',
      'a ',
      ' a',
      '“b”',
      '"b"',
      '',
      '…',
      '...',
      'é',
      'é',
    ];
    const pick = () => vocabulary[Math.floor(random() * vocabulary.length)];
    for (let round = 0; round < 500; round += 1) {
      const lines = Array.from({ length: Math.floor(random() * 25) }, pick);
      const pattern = Array.from(
        { length: 1 + Math.floor(random() * 7) },
        pick,
      );
      const start = Math.floor(random() * (lines.length + 2));
      const eof = random() < 0.5;
      let expected: ReturnType<typeof seekMatch>;
      for (let level = 0; level < norms.length; level += 1) {
        const norm = norms[level];
        const normalizedPattern = pattern.map(norm);
        const at = (index: number) =>
          normalizedPattern.every(
            (line, offset) => norm(lines[index + offset]) === line,
          );
        const last = lines.length - pattern.length;
        if (eof) {
          if (last >= start && at(last)) {
            expected = { index: last, exact: level === 0 };
          }
        } else {
          for (let index = start; index <= last; index += 1) {
            if (at(index)) {
              expected = { index, exact: level === 0 };
              break;
            }
          }
        }
        if (expected) break;
      }
      expect(seekMatch(lines, pattern, start, eof)).toEqual(expected);
    }
  });

  test('rescueByPrefixSuffix validates contents but reuses normalization across chunks', () => {
    const chunks = Array.from({ length: 4 }, (_, chunkIndex) => ({
      old_lines: [
        `left-${chunkIndex}`,
        `stale-${chunkIndex}`,
        `right-${chunkIndex}`,
      ],
      new_lines: [
        `left-${chunkIndex}`,
        `fresh-${chunkIndex}`,
        `right-${chunkIndex}`,
      ],
    }));
    const lines: string[] = [];
    for (const chunk of chunks) {
      for (let filler = 0; filler < 200; filler += 1) {
        lines.push(`filler-${filler}`);
      }
      lines.push(...chunk.old_lines);
    }

    const counted = countedLines(lines);
    const trimEnd = spyOn(String.prototype, 'trimEnd');
    try {
      const results = chunks.map((chunk) =>
        rescueByPrefixSuffix(counted.lines, chunk, 0),
      );
      expect(results.every((result) => result.kind === 'match')).toBe(true);
      expect(trimEnd).toHaveBeenCalledTimes(lines.length + 2 * chunks.length);
      expect(counted.reads()).toBeLessThanOrEqual(
        chunks.length * (lines.length + 2),
      );
    } finally {
      trimEnd.mockRestore();
    }
  });

  test('normalization caches invalidate edits, splices and array length changes', () => {
    const lines = ['left  ', 'stale', 'right  '];
    const chunk = {
      old_lines: ['left', 'old', 'right'],
      new_lines: ['left', 'new', 'right'],
    };
    expect(rescueByPrefixSuffix(lines, chunk, 0).kind).toBe('match');
    expect(seekMatch(lines, ['left'], 0)).toEqual({ index: 0, exact: false });
    lines[0] = 'missing';
    expect(rescueByPrefixSuffix(lines, chunk, 0)).toEqual({
      kind: 'miss',
    });
    expect(seekMatch(lines, ['left'], 0)).toBeUndefined();
    lines.splice(0, 1, 'left  ', 'extra');
    expect(rescueByPrefixSuffix(lines, chunk, 0)).toEqual({ kind: 'miss' });
    lines.length = 1;
    expect(rescueByPrefixSuffix(lines, chunk, 0)).toEqual({
      kind: 'miss',
    });
    lines.push('stale', 'right  ');
    expect(rescueByPrefixSuffix(lines, chunk, 0).kind).toBe('match');
  });
});
