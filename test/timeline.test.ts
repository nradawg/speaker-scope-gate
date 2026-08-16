import { describe, expect, it } from 'vitest';
import {
  DiarizationTimeline,
  SpeakerScopeError,
  normalizeIntervals,
  subtractIntervals,
  type TimelineConfig,
} from '../src/index.js';

const cfg: TimelineConfig = { acceptAbove: 0.8, rejectBelow: 0.4, overlapToleranceMs: 20 };

function fresh(): DiarizationTimeline {
  return new DiarizationTimeline(cfg);
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof SpeakerScopeError) return err.code;
    throw err;
  }
  throw new Error('expected the call to throw a SpeakerScopeError');
}

describe('interval arithmetic', () => {
  it('merges touching and overlapping intervals', () => {
    expect(
      normalizeIntervals([
        { startMs: 100, endMs: 200 },
        { startMs: 180, endMs: 250 },
        { startMs: 250, endMs: 300 },
        { startMs: 900, endMs: 950 },
      ]),
    ).toEqual([
      { startMs: 100, endMs: 300 },
      { startMs: 900, endMs: 950 },
    ]);
  });

  it('drops empty intervals rather than keeping zero width markers', () => {
    expect(normalizeIntervals([{ startMs: 100, endMs: 100 }])).toEqual([]);
  });

  it('subtracts a cover from a probe leaving the gaps', () => {
    expect(subtractIntervals({ startMs: 0, endMs: 1000 }, [{ startMs: 200, endMs: 400 }])).toEqual([
      { startMs: 0, endMs: 200 },
      { startMs: 400, endMs: 1000 },
    ]);
  });

  it('returns nothing when the cover swallows the probe', () => {
    expect(subtractIntervals({ startMs: 100, endMs: 200 }, [{ startMs: 0, endMs: 500 }])).toEqual([]);
  });
});

describe('update validation', () => {
  it('refuses a revision that does not advance', () => {
    const t = fresh();
    t.apply({ revision: 3, finalizedThroughMs: 0 });
    expect(codeOf(() => t.apply({ revision: 3, finalizedThroughMs: 0 }))).toBe('staleRevision');
    expect(codeOf(() => t.apply({ revision: 2, finalizedThroughMs: 0 }))).toBe('staleRevision');
  });

  it('refuses a fractional or missing revision', () => {
    const t = fresh();
    expect(codeOf(() => t.apply({ revision: 1.5, finalizedThroughMs: 0 }))).toBe('invalidUpdate');
  });

  it('refuses a watermark that moves backwards', () => {
    const t = fresh();
    t.apply({ revision: 0, finalizedThroughMs: 5000 });
    expect(codeOf(() => t.apply({ revision: 1, finalizedThroughMs: 4000 }))).toBe('watermarkRegression');
  });

  it('refuses a segment whose end is at or before its start', () => {
    const t = fresh();
    expect(
      codeOf(() =>
        t.apply({
          revision: 0,
          finalizedThroughMs: 0,
          segments: [{ segmentId: 's1', startMs: 500, endMs: 500, label: 'c1' }],
        }),
      ),
    ).toBe('invalidSegment');
  });

  it('refuses an empty segment id and an empty label', () => {
    const t = fresh();
    expect(
      codeOf(() =>
        t.apply({ revision: 0, finalizedThroughMs: 0, segments: [{ segmentId: '', startMs: 0, endMs: 10, label: 'c1' }] }),
      ),
    ).toBe('invalidSegment');
    expect(
      codeOf(() =>
        t.apply({ revision: 0, finalizedThroughMs: 0, segments: [{ segmentId: 's', startMs: 0, endMs: 10, label: '  ' }] }),
      ),
    ).toBe('invalidSegment');
  });

  it('refuses a non finite timestamp because NaN makes every comparison false', () => {
    const t = fresh();
    expect(
      codeOf(() =>
        t.apply({
          revision: 0,
          finalizedThroughMs: 0,
          segments: [{ segmentId: 's', startMs: Number.NaN, endMs: 10, label: 'c1' }],
        }),
      ),
    ).toBe('invalidSegment');
  });

  it('refuses a non finite verification score', () => {
    const t = fresh();
    expect(
      codeOf(() =>
        t.apply({
          revision: 0,
          finalizedThroughMs: 0,
          segments: [{ segmentId: 's', startMs: 0, endMs: 10, label: 'c1', score: Number.NaN }],
        }),
      ),
    ).toBe('invalidSegment');
  });

  it('refuses a relabel naming a segment it has never seen', () => {
    const t = fresh();
    expect(codeOf(() => t.apply({ revision: 0, finalizedThroughMs: 0, relabel: { ghost: 'c9' } }))).toBe(
      'unknownSegment',
    );
  });

  it('refuses a merge naming a label no segment carries', () => {
    const t = fresh();
    t.apply({ revision: 0, finalizedThroughMs: 0, segments: [{ segmentId: 's', startMs: 0, endMs: 10, label: 'c1' }] });
    expect(codeOf(() => t.apply({ revision: 1, finalizedThroughMs: 0, mergeLabels: { c7: 'c1' } }))).toBe('unknownLabel');
  });

  it('refuses a chained merge because the result depends on application order', () => {
    const t = fresh();
    t.apply({
      revision: 0,
      finalizedThroughMs: 0,
      segments: [
        { segmentId: 'a', startMs: 0, endMs: 100, label: 'A' },
        { segmentId: 'b', startMs: 200, endMs: 300, label: 'B' },
      ],
    });
    expect(codeOf(() => t.apply({ revision: 1, finalizedThroughMs: 0, mergeLabels: { A: 'B', B: 'C' } }))).toBe(
      'invalidUpdate',
    );
  });

  it('refuses two simultaneous segments carrying the same label', () => {
    const t = fresh();
    expect(
      codeOf(() =>
        t.apply({
          revision: 0,
          finalizedThroughMs: 0,
          segments: [
            { segmentId: 'a', startMs: 0, endMs: 1000, label: 'A' },
            { segmentId: 'b', startMs: 500, endMs: 1500, label: 'A' },
          ],
        }),
      ),
    ).toBe('invalidUpdate');
  });

  it('refuses an empty overlap region', () => {
    const t = fresh();
    expect(
      codeOf(() => t.apply({ revision: 0, finalizedThroughMs: 0, overlaps: [{ startMs: 10, endMs: 10 }] })),
    ).toBe('invalidUpdate');
  });

  it('leaves the timeline untouched when an update is rejected part way through', () => {
    const t = fresh();
    t.apply({ revision: 0, finalizedThroughMs: 0, segments: [{ segmentId: 'a', startMs: 0, endMs: 100, label: 'A' }] });
    expect(
      codeOf(() =>
        t.apply({
          revision: 1,
          finalizedThroughMs: 0,
          segments: [{ segmentId: 'b', startMs: 200, endMs: 300, label: 'B' }],
          relabel: { ghost: 'C' },
        }),
      ),
    ).toBe('unknownSegment');
    expect(t.revision).toBe(0);
    expect(t.segments().map((s) => s.segmentId)).toEqual(['a']);
  });
});

describe('label remapping', () => {
  it('applies a merge across every segment carrying the old label', () => {
    const t = fresh();
    t.apply({
      revision: 0,
      finalizedThroughMs: 0,
      segments: [
        { segmentId: 'a', startMs: 0, endMs: 100, label: 'A' },
        { segmentId: 'b', startMs: 200, endMs: 300, label: 'A' },
        { segmentId: 'c', startMs: 400, endMs: 500, label: 'B' },
      ],
    });
    t.apply({ revision: 1, finalizedThroughMs: 0, mergeLabels: { A: 'B' } });
    expect(t.segments().map((s) => s.label)).toEqual(['B', 'B', 'B']);
  });

  it('lets a per segment split win over a cluster merge in the same revision', () => {
    const t = fresh();
    t.apply({
      revision: 0,
      finalizedThroughMs: 0,
      segments: [
        { segmentId: 'a', startMs: 0, endMs: 100, label: 'A' },
        { segmentId: 'b', startMs: 200, endMs: 300, label: 'A' },
      ],
    });
    t.apply({ revision: 1, finalizedThroughMs: 0, mergeLabels: { A: 'B' }, relabel: { b: 'C' } });
    expect(t.segment('a')?.label).toBe('B');
    expect(t.segment('b')?.label).toBe('C');
  });

  it('treats a self mapping merge as a no operation rather than a chain', () => {
    const t = fresh();
    t.apply({ revision: 0, finalizedThroughMs: 0, segments: [{ segmentId: 'a', startMs: 0, endMs: 100, label: 'A' }] });
    expect(() => t.apply({ revision: 1, finalizedThroughMs: 0, mergeLabels: { A: 'A' } })).not.toThrow();
    expect(t.segment('a')?.label).toBe('A');
  });

  it('keeps a verification score that a later re declaration omits', () => {
    const t = fresh();
    t.apply({
      revision: 0,
      finalizedThroughMs: 0,
      segments: [{ segmentId: 'a', startMs: 0, endMs: 100, label: 'A', score: 0.95 }],
    });
    t.apply({ revision: 1, finalizedThroughMs: 0, segments: [{ segmentId: 'a', startMs: 0, endMs: 120, label: 'A' }] });
    expect(t.segment('a')?.score).toBe(0.95);
    expect(t.segment('a')?.endMs).toBe(120);
  });
});

describe('settlement and seal breaches', () => {
  it('marks a segment settled once the watermark passes its end', () => {
    const t = fresh();
    t.apply({ revision: 0, finalizedThroughMs: 0, segments: [{ segmentId: 'a', startMs: 0, endMs: 100, label: 'A' }] });
    const before = t.segment('a');
    expect(before !== undefined && t.isSettled(before)).toBe(false);
    t.apply({ revision: 1, finalizedThroughMs: 100 });
    const after = t.segment('a');
    expect(after !== undefined && t.isSettled(after)).toBe(true);
  });

  it('reports a label change over settled audio as a seal breach', () => {
    const t = fresh();
    t.apply({ revision: 0, finalizedThroughMs: 0, segments: [{ segmentId: 'a', startMs: 0, endMs: 100, label: 'A' }] });
    t.apply({ revision: 1, finalizedThroughMs: 500 });
    const out = t.apply({ revision: 2, finalizedThroughMs: 500, relabel: { a: 'B' } });
    expect(out.sealBreaches).toHaveLength(1);
    expect(out.sealBreaches[0]?.kind).toBe('label');
    expect(out.sealBreaches[0]?.segmentId).toBe('a');
  });

  it('reports a boundary change over settled audio as a seal breach', () => {
    const t = fresh();
    t.apply({ revision: 0, finalizedThroughMs: 500, segments: [{ segmentId: 'a', startMs: 0, endMs: 100, label: 'A' }] });
    const out = t.apply({
      revision: 1,
      finalizedThroughMs: 500,
      segments: [{ segmentId: 'a', startMs: 0, endMs: 140, label: 'A' }],
    });
    expect(out.sealBreaches.map((b) => b.kind)).toEqual(['boundary']);
  });

  it('reports an evidence class change over settled audio as a seal breach', () => {
    const t = fresh();
    t.apply({
      revision: 0,
      finalizedThroughMs: 500,
      segments: [{ segmentId: 'a', startMs: 0, endMs: 100, label: 'A', score: 0.9 }],
    });
    const out = t.apply({
      revision: 1,
      finalizedThroughMs: 500,
      segments: [{ segmentId: 'a', startMs: 0, endMs: 100, label: 'A', score: 0.1 }],
    });
    expect(out.sealBreaches.map((b) => b.kind)).toEqual(['evidence']);
  });

  it('does not report a score change that stays inside the same class', () => {
    const t = fresh();
    t.apply({
      revision: 0,
      finalizedThroughMs: 500,
      segments: [{ segmentId: 'a', startMs: 0, endMs: 100, label: 'A', score: 0.9 }],
    });
    const out = t.apply({
      revision: 1,
      finalizedThroughMs: 500,
      segments: [{ segmentId: 'a', startMs: 0, endMs: 100, label: 'A', score: 0.97 }],
    });
    expect(out.sealBreaches).toEqual([]);
  });

  it('reports concurrent speech reported late over settled audio', () => {
    const t = fresh();
    t.apply({ revision: 0, finalizedThroughMs: 500, segments: [{ segmentId: 'a', startMs: 0, endMs: 100, label: 'A' }] });
    const out = t.apply({ revision: 1, finalizedThroughMs: 500, overlaps: [{ startMs: 20, endMs: 80 }] });
    expect(out.sealBreaches.map((b) => b.kind)).toEqual(['overlap']);
    expect(out.sealBreaches[0]?.range).toEqual({ startMs: 20, endMs: 80 });
  });

  it('does not report changes to audio that was never settled', () => {
    const t = fresh();
    t.apply({ revision: 0, finalizedThroughMs: 0, segments: [{ segmentId: 'a', startMs: 0, endMs: 100, label: 'A' }] });
    const out = t.apply({
      revision: 1,
      finalizedThroughMs: 0,
      relabel: { a: 'B' },
      overlaps: [{ startMs: 10, endMs: 90 }],
    });
    expect(out.sealBreaches).toEqual([]);
  });

  it('reports no breach when a merge and a split cancel out inside one revision', () => {
    const t = fresh();
    t.apply({ revision: 0, finalizedThroughMs: 500, segments: [{ segmentId: 'a', startMs: 0, endMs: 100, label: 'A' }] });
    const out = t.apply({ revision: 1, finalizedThroughMs: 500, mergeLabels: { A: 'B' }, relabel: { a: 'A' } });
    expect(out.sealBreaches).toEqual([]);
    expect(t.segment('a')?.label).toBe('A');
  });
});

describe('derived overlap', () => {
  it('derives concurrent speech from two differently labelled segments that overlap', () => {
    const t = fresh();
    t.apply({
      revision: 0,
      finalizedThroughMs: 0,
      segments: [
        { segmentId: 'a', startMs: 0, endMs: 1000, label: 'A' },
        { segmentId: 'b', startMs: 600, endMs: 1500, label: 'B' },
      ],
    });
    expect(t.overlapRegions()).toEqual([{ startMs: 600, endMs: 1000 }]);
  });

  it('ignores an intersection inside the jitter tolerance', () => {
    const t = fresh();
    t.apply({
      revision: 0,
      finalizedThroughMs: 0,
      segments: [
        { segmentId: 'a', startMs: 0, endMs: 1000, label: 'A' },
        { segmentId: 'b', startMs: 990, endMs: 1500, label: 'B' },
      ],
    });
    expect(t.overlapRegions()).toEqual([]);
  });

  it('unions derived and explicit overlap regions', () => {
    const t = fresh();
    t.apply({
      revision: 0,
      finalizedThroughMs: 0,
      segments: [
        { segmentId: 'a', startMs: 0, endMs: 1000, label: 'A' },
        { segmentId: 'b', startMs: 600, endMs: 1500, label: 'B' },
      ],
      overlaps: [{ startMs: 900, endMs: 1200 }],
    });
    expect(t.overlapRegions()).toEqual([{ startMs: 600, endMs: 1200 }]);
  });
});
