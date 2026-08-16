import { describe, expect, it } from 'vitest';
import {
  DiarizationTimeline,
  SpeakerScopeError,
  scopeTranscript,
  segmentVerdict,
  validateTranscript,
  type StoredSegment,
  type TimelineConfig,
  type TranscriptInput,
} from '../src/index.js';

const cfg: TimelineConfig = { acceptAbove: 0.8, rejectBelow: 0.4, overlapToleranceMs: 20 };

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof SpeakerScopeError) return err.code;
    throw err;
  }
  throw new Error('expected the call to throw a SpeakerScopeError');
}

function verdictOfSegment(t: DiarizationTimeline, id: string) {
  const seg = t.segment(id) as StoredSegment;
  return segmentVerdict(seg, t, cfg);
}

/** Words on a 100 ms grid, so a caller can lay out a turn by index. */
function grid(text: string, fromMs: number, stepMs = 100) {
  return text.split(' ').map((w, i) => ({
    text: w,
    startMs: fromMs + i * stepMs,
    endMs: fromMs + (i + 1) * stepMs,
  }));
}

function scope(t: DiarizationTimeline, input: TranscriptInput) {
  return scopeTranscript(validateTranscript(input), t, cfg);
}

describe('segment verdicts', () => {
  it('reads a measured accept over settled audio as verified-settled', () => {
    const t = new DiarizationTimeline(cfg);
    t.apply({
      revision: 0,
      finalizedThroughMs: 1000,
      segments: [{ segmentId: 'a', startMs: 0, endMs: 500, label: 'A', score: 0.92 }],
    });
    expect(verdictOfSegment(t, 'a')).toMatchObject({ verdict: 'enrolled', assurance: 'verified-settled' });
  });

  it('drops a measured accept to verified-provisional while the audio is unsettled', () => {
    const t = new DiarizationTimeline(cfg);
    t.apply({
      revision: 0,
      finalizedThroughMs: 0,
      segments: [{ segmentId: 'a', startMs: 0, endMs: 500, label: 'A', score: 0.92 }],
    });
    expect(verdictOfSegment(t, 'a')).toMatchObject({ verdict: 'enrolled', assurance: 'verified-provisional' });
  });

  it('reads a measured reject as another speaker', () => {
    const t = new DiarizationTimeline(cfg);
    t.apply({
      revision: 0,
      finalizedThroughMs: 1000,
      segments: [{ segmentId: 'a', startMs: 0, endMs: 500, label: 'A', score: 0.1 }],
    });
    expect(verdictOfSegment(t, 'a')).toMatchObject({ verdict: 'other', assurance: 'none' });
  });

  it('refuses to round a score that lands between the thresholds', () => {
    const t = new DiarizationTimeline(cfg);
    t.apply({
      revision: 0,
      finalizedThroughMs: 1000,
      segments: [{ segmentId: 'a', startMs: 0, endMs: 500, label: 'A', score: 0.79 }],
    });
    expect(verdictOfSegment(t, 'a').verdict).toBe('indeterminate');
  });

  it('inherits an accept through the cluster to an unmeasured segment', () => {
    const t = new DiarizationTimeline(cfg);
    t.apply({
      revision: 0,
      finalizedThroughMs: 5000,
      segments: [
        { segmentId: 'a', startMs: 0, endMs: 500, label: 'A', score: 0.92 },
        { segmentId: 'b', startMs: 600, endMs: 900, label: 'A' },
      ],
    });
    expect(verdictOfSegment(t, 'b')).toMatchObject({ verdict: 'enrolled', assurance: 'inherited' });
  });

  it('never lets an inherited verdict reach settled assurance even on finalized audio', () => {
    const t = new DiarizationTimeline(cfg);
    t.apply({
      revision: 0,
      finalizedThroughMs: 100_000,
      segments: [
        { segmentId: 'a', startMs: 0, endMs: 500, label: 'A', score: 0.99 },
        { segmentId: 'b', startMs: 600, endMs: 900, label: 'A' },
      ],
    });
    expect(verdictOfSegment(t, 'b').assurance).toBe('inherited');
  });

  it('collapses an unmeasured member to contested when its cluster holds an accept and a reject', () => {
    const t = new DiarizationTimeline(cfg);
    t.apply({
      revision: 0,
      finalizedThroughMs: 5000,
      segments: [
        { segmentId: 'a', startMs: 0, endMs: 500, label: 'A', score: 0.92 },
        { segmentId: 'b', startMs: 600, endMs: 900, label: 'A' },
        { segmentId: 'c', startMs: 1000, endMs: 1400, label: 'A', score: 0.05 },
      ],
    });
    expect(verdictOfSegment(t, 'b').verdict).toBe('contested');
  });

  it('keeps a measured member of an incoherent cluster on its own measurement', () => {
    const t = new DiarizationTimeline(cfg);
    t.apply({
      revision: 0,
      finalizedThroughMs: 5000,
      segments: [
        { segmentId: 'a', startMs: 0, endMs: 500, label: 'A', score: 0.92 },
        { segmentId: 'c', startMs: 1000, endMs: 1400, label: 'A', score: 0.05 },
      ],
    });
    expect(verdictOfSegment(t, 'a').verdict).toBe('enrolled');
    expect(verdictOfSegment(t, 'c').verdict).toBe('other');
  });

  it('inherits a reject through the cluster', () => {
    const t = new DiarizationTimeline(cfg);
    t.apply({
      revision: 0,
      finalizedThroughMs: 5000,
      segments: [
        { segmentId: 'a', startMs: 0, endMs: 500, label: 'A', score: 0.05 },
        { segmentId: 'b', startMs: 600, endMs: 900, label: 'A' },
      ],
    });
    expect(verdictOfSegment(t, 'b').verdict).toBe('other');
  });

  it('reports a cluster with no evidence at all as unverified', () => {
    const t = new DiarizationTimeline(cfg);
    t.apply({
      revision: 0,
      finalizedThroughMs: 5000,
      segments: [{ segmentId: 'a', startMs: 0, endMs: 500, label: 'A' }],
    });
    expect(verdictOfSegment(t, 'a').verdict).toBe('unverified');
  });

  it('reports a cluster whose only evidence is in the band as indeterminate', () => {
    const t = new DiarizationTimeline(cfg);
    t.apply({
      revision: 0,
      finalizedThroughMs: 5000,
      segments: [
        { segmentId: 'a', startMs: 0, endMs: 500, label: 'A', score: 0.6 },
        { segmentId: 'b', startMs: 600, endMs: 900, label: 'A' },
      ],
    });
    expect(verdictOfSegment(t, 'b').verdict).toBe('indeterminate');
  });
});

describe('transcript validation', () => {
  it('refuses a transcript window with no width', () => {
    expect(
      codeOf(() => validateTranscript({ transcriptId: 't', startMs: 100, endMs: 100, text: 'hello' })),
    ).toBe('invalidTranscript');
  });

  it('refuses words that are out of order', () => {
    expect(
      codeOf(() =>
        validateTranscript({
          transcriptId: 't',
          startMs: 0,
          endMs: 1000,
          text: 'one two',
          words: [
            { text: 'one', startMs: 400, endMs: 600 },
            { text: 'two', startMs: 100, endMs: 300 },
          ],
        }),
      ),
    ).toBe('invalidTranscript');
  });

  it('refuses a word that sits outside the transcript window', () => {
    expect(
      codeOf(() =>
        validateTranscript({
          transcriptId: 't',
          startMs: 0,
          endMs: 500,
          text: 'one',
          words: [{ text: 'one', startMs: 400, endMs: 900 }],
        }),
      ),
    ).toBe('invalidTranscript');
  });

  it('refuses a word list that does not reconstruct the text', () => {
    expect(
      codeOf(() =>
        validateTranscript({
          transcriptId: 't',
          startMs: 0,
          endMs: 1000,
          text: 'send the wire',
          words: grid('send the', 0),
        }),
      ),
    ).toBe('invalidTranscript');
  });

  it('accepts a word list that reconstructs the text once whitespace is normalized', () => {
    const stored = validateTranscript({
      transcriptId: 't',
      startMs: 0,
      endMs: 1000,
      text: '  send   the  wire ',
      words: grid('send the wire', 0),
    });
    expect(stored.words).toHaveLength(3);
  });

  it('refuses an empty word entry', () => {
    expect(
      codeOf(() =>
        validateTranscript({
          transcriptId: 't',
          startMs: 0,
          endMs: 1000,
          text: 'hi',
          words: [
            { text: 'hi', startMs: 0, endMs: 100 },
            { text: '  ', startMs: 100, endMs: 200 },
          ],
        }),
      ),
    ).toBe('invalidTranscript');
  });

  it('refuses an inverted word interval', () => {
    expect(
      codeOf(() =>
        validateTranscript({
          transcriptId: 't',
          startMs: 0,
          endMs: 1000,
          text: 'hi',
          words: [{ text: 'hi', startMs: 300, endMs: 200 }],
        }),
      ),
    ).toBe('invalidTranscript');
  });
});

describe('projecting a transcript onto the timeline', () => {
  it('splits a turn at the speaker boundary instead of labelling the whole window', () => {
    const t = new DiarizationTimeline(cfg);
    t.apply({
      revision: 0,
      finalizedThroughMs: 10_000,
      segments: [
        { segmentId: 'me', startMs: 0, endMs: 300, label: 'A', score: 0.95 },
        { segmentId: 'tv', startMs: 300, endMs: 600, label: 'B', score: 0.02 },
      ],
    });
    const turn = scope(t, {
      transcriptId: 't1',
      startMs: 0,
      endMs: 600,
      text: 'check the calendar wire ten thousand',
      words: [...grid('check the calendar', 0), ...grid('wire ten thousand', 300)],
      isFinal: true,
    });
    expect(turn.enrolled.map((s) => s.text)).toEqual(['check the calendar']);
    expect(turn.quarantined.map((s) => s.text)).toEqual(['wire ten thousand']);
  });

  it('marks a word that straddles two disagreeing segments as contested', () => {
    const t = new DiarizationTimeline(cfg);
    t.apply({
      revision: 0,
      finalizedThroughMs: 10_000,
      segments: [
        { segmentId: 'me', startMs: 0, endMs: 250, label: 'A', score: 0.95 },
        { segmentId: 'tv', startMs: 250, endMs: 600, label: 'B', score: 0.02 },
      ],
    });
    const turn = scope(t, {
      transcriptId: 't1',
      startMs: 0,
      endMs: 600,
      text: 'one two three',
      words: grid('one two three', 0),
      isFinal: true,
    });
    // "three" runs from 200 to 300 ms and the boundary sits at 250, so half of
    // it is the enrolled speaker and half is the television.
    const straddler = turn.spans.find((s) => s.text === 'three');
    expect(straddler?.verdict).toBe('contested');
    expect(straddler?.segmentIds).toEqual(['me', 'tv']);
  });

  it('marks words with no covering segment as unattributed', () => {
    const t = new DiarizationTimeline(cfg);
    t.apply({
      revision: 0,
      finalizedThroughMs: 10_000,
      segments: [{ segmentId: 'me', startMs: 0, endMs: 200, label: 'A', score: 0.95 }],
    });
    const turn = scope(t, {
      transcriptId: 't1',
      startMs: 0,
      endMs: 500,
      text: 'one two three four five',
      words: grid('one two three four five', 0),
      isFinal: true,
    });
    expect(turn.spans.map((s) => s.verdict)).toEqual(['enrolled', 'unattributed']);
  });

  it('quarantines words inside an explicit concurrent speech region', () => {
    const t = new DiarizationTimeline(cfg);
    t.apply({
      revision: 0,
      finalizedThroughMs: 10_000,
      segments: [{ segmentId: 'me', startMs: 0, endMs: 500, label: 'A', score: 0.95 }],
      overlaps: [{ startMs: 200, endMs: 300 }],
    });
    const turn = scope(t, {
      transcriptId: 't1',
      startMs: 0,
      endMs: 500,
      text: 'one two three four five',
      words: grid('one two three four five', 0),
      isFinal: true,
    });
    expect(turn.spans.map((s) => `${s.text}:${s.verdict}`)).toEqual([
      'one two:enrolled',
      'three:contested',
      'four five:enrolled',
    ]);
  });

  it('quarantines words where the diarizer itself emitted two labels at once', () => {
    const t = new DiarizationTimeline(cfg);
    t.apply({
      revision: 0,
      finalizedThroughMs: 10_000,
      segments: [
        { segmentId: 'me', startMs: 0, endMs: 500, label: 'A', score: 0.95 },
        { segmentId: 'tv', startMs: 200, endMs: 300, label: 'B', score: 0.02 },
      ],
    });
    const turn = scope(t, {
      transcriptId: 't1',
      startMs: 0,
      endMs: 500,
      text: 'one two three four five',
      words: grid('one two three four five', 0),
      isFinal: true,
    });
    expect(turn.spans.map((s) => s.verdict)).toEqual(['enrolled', 'contested', 'enrolled']);
  });

  it('attributes a whole windowed transcript when one verdict covers it', () => {
    const t = new DiarizationTimeline(cfg);
    t.apply({
      revision: 0,
      finalizedThroughMs: 10_000,
      segments: [{ segmentId: 'me', startMs: 0, endMs: 500, label: 'A', score: 0.95 }],
    });
    const turn = scope(t, { transcriptId: 't1', startMs: 0, endMs: 500, text: 'read my calendar', isFinal: true });
    expect(turn.spans).toHaveLength(1);
    expect(turn.spans[0]?.verdict).toBe('enrolled');
  });

  it('refuses to cut a windowed transcript that covers two speakers', () => {
    const t = new DiarizationTimeline(cfg);
    t.apply({
      revision: 0,
      finalizedThroughMs: 10_000,
      segments: [
        { segmentId: 'me', startMs: 0, endMs: 300, label: 'A', score: 0.95 },
        { segmentId: 'tv', startMs: 300, endMs: 600, label: 'B', score: 0.02 },
      ],
    });
    const turn = scope(t, {
      transcriptId: 't1',
      startMs: 0,
      endMs: 600,
      text: 'check the calendar wire ten thousand',
      isFinal: true,
    });
    expect(turn.spans).toHaveLength(1);
    expect(turn.spans[0]?.verdict).toBe('contested');
    expect(turn.enrolled).toHaveLength(0);
  });

  it('refuses a windowed transcript that leaves audio uncovered', () => {
    const t = new DiarizationTimeline(cfg);
    t.apply({
      revision: 0,
      finalizedThroughMs: 10_000,
      segments: [{ segmentId: 'me', startMs: 0, endMs: 300, label: 'A', score: 0.95 }],
    });
    const turn = scope(t, { transcriptId: 't1', startMs: 0, endMs: 900, text: 'check the calendar', isFinal: true });
    expect(turn.spans[0]?.verdict).toBe('contested');
  });

  it('keeps a short word attributable by capping the tolerance at half its width', () => {
    const t = new DiarizationTimeline(cfg);
    t.apply({
      revision: 0,
      finalizedThroughMs: 10_000,
      segments: [{ segmentId: 'me', startMs: 0, endMs: 500, label: 'A', score: 0.95 }],
    });
    const turn = scope(t, {
      transcriptId: 't1',
      startMs: 0,
      endMs: 500,
      text: 'yes',
      words: [{ text: 'yes', startMs: 480, endMs: 500 }],
      isFinal: true,
    });
    expect(turn.spans[0]?.verdict).toBe('enrolled');
  });

  it('locates a zero width word by point containment rather than dropping it', () => {
    const t = new DiarizationTimeline(cfg);
    t.apply({
      revision: 0,
      finalizedThroughMs: 10_000,
      segments: [{ segmentId: 'me', startMs: 0, endMs: 500, label: 'A', score: 0.95 }],
    });
    const turn = scope(t, {
      transcriptId: 't1',
      startMs: 0,
      endMs: 500,
      text: 'ok',
      words: [{ text: 'ok', startMs: 250, endMs: 250 }],
      isFinal: true,
    });
    expect(turn.spans[0]?.verdict).toBe('enrolled');
  });

  it('reports the weakest assurance across the enrolled spans of a turn', () => {
    const t = new DiarizationTimeline(cfg);
    t.apply({
      revision: 0,
      finalizedThroughMs: 300,
      segments: [
        { segmentId: 'early', startMs: 0, endMs: 300, label: 'A', score: 0.95 },
        { segmentId: 'late', startMs: 300, endMs: 600, label: 'B', score: 0.95 },
      ],
    });
    const turn = scope(t, {
      transcriptId: 't1',
      startMs: 0,
      endMs: 600,
      text: 'one two three four five six',
      words: grid('one two three four five six', 0),
      isFinal: true,
    });
    expect(turn.assurance).toBe('verified-provisional');
  });
});
