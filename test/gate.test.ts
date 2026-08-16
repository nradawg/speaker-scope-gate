import { describe, expect, it } from 'vitest';
import { SpeakerScopeError, SpeakerScopeGate, type LedgerEntry } from '../src/index.js';

function gate(): SpeakerScopeGate {
  return new SpeakerScopeGate({ enrolledSpeakerId: 'nick', acceptAbove: 0.8, rejectBelow: 0.4 });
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

function grid(text: string, fromMs: number, stepMs = 100) {
  return text.split(' ').map((w, i) => ({
    text: w,
    startMs: fromMs + i * stepMs,
    endMs: fromMs + (i + 1) * stepMs,
  }));
}

function kinds(ledger: readonly LedgerEntry[]): string[] {
  return ledger.map((e) => e.kind);
}

/**
 * The implementation this library exists to replace: keep the diarization label
 * that was attached to the segment, and authorize when it equals the enrolled
 * speaker's label. Used below to show, on the same inputs, what it lets through.
 */
function naiveAuthorize(currentLabel: string | undefined, enrolledLabel: string): boolean {
  return currentLabel === enrolledLabel;
}

describe('configuration', () => {
  it('refuses a single threshold because that removes the indeterminate band', () => {
    expect(
      codeOf(() => new SpeakerScopeGate({ enrolledSpeakerId: 'nick', acceptAbove: 0.5, rejectBelow: 0.5 })),
    ).toBe('badConfig');
  });

  it('refuses thresholds in the wrong order', () => {
    expect(
      codeOf(() => new SpeakerScopeGate({ enrolledSpeakerId: 'nick', acceptAbove: 0.3, rejectBelow: 0.7 })),
    ).toBe('badConfig');
  });

  it('refuses an empty enrolled speaker id', () => {
    expect(codeOf(() => new SpeakerScopeGate({ enrolledSpeakerId: '', acceptAbove: 0.8, rejectBelow: 0.4 }))).toBe(
      'invalidSegment',
    );
  });

  it('refuses a negative overlap tolerance', () => {
    expect(
      codeOf(
        () =>
          new SpeakerScopeGate({
            enrolledSpeakerId: 'nick',
            acceptAbove: 0.8,
            rejectBelow: 0.4,
            overlapToleranceMs: -5,
          }),
      ),
    ).toBe('badConfig');
  });
});

describe('the happy path', () => {
  it('grants on a final, settled, fully verified turn', () => {
    const g = gate();
    g.observeDiarization({
      revision: 0,
      finalizedThroughMs: 5000,
      segments: [{ segmentId: 's1', startMs: 0, endMs: 400, label: 'spk1', score: 0.95 }],
    });
    g.observeTranscript({
      transcriptId: 't1',
      startMs: 0,
      endMs: 400,
      text: 'read my calendar',
      words: grid('read my calendar', 0),
      isFinal: true,
    });
    const d = g.authorize({ requestId: 'r1', transcriptId: 't1', action: 'calendar.read' });
    expect(d.granted).toBe(true);
    expect(d.assurance).toBe('verified-settled');
    expect(kinds(g.ledger())).toEqual(['granted']);
  });

  it('narrows the basis to the words the caller named', () => {
    const g = gate();
    g.observeDiarization({
      revision: 0,
      finalizedThroughMs: 5000,
      segments: [{ segmentId: 's1', startMs: 0, endMs: 400, label: 'spk1', score: 0.95 }],
    });
    g.observeTranscript({
      transcriptId: 't1',
      startMs: 0,
      endMs: 400,
      text: 'send the wire',
      words: grid('send the wire', 0),
      isFinal: true,
    });
    const d = g.authorize({ requestId: 'r1', transcriptId: 't1', action: 'wire.send', utterance: 'the wire' });
    expect(d.granted).toBe(true);
    expect(d.basis).toEqual([{ startMs: 100, endMs: 300, text: 'the wire', segmentIds: ['s1'] }]);
  });

  it('matches an utterance across case and trailing punctuation', () => {
    const g = gate();
    g.observeDiarization({
      revision: 0,
      finalizedThroughMs: 5000,
      segments: [{ segmentId: 's1', startMs: 0, endMs: 400, label: 'spk1', score: 0.95 }],
    });
    g.observeTranscript({
      transcriptId: 't1',
      startMs: 0,
      endMs: 400,
      text: 'Send the wire, please',
      words: grid('Send the wire, please', 0),
      isFinal: true,
    });
    expect(
      g.authorize({ requestId: 'r1', transcriptId: 't1', action: 'wire.send', utterance: 'send the wire' }).granted,
    ).toBe(true);
  });
});

describe('refusals', () => {
  it('denies when nothing in the turn is the enrolled speaker', () => {
    const g = gate();
    g.observeDiarization({
      revision: 0,
      finalizedThroughMs: 5000,
      segments: [{ segmentId: 'tv', startMs: 0, endMs: 400, label: 'spk2', score: 0.05 }],
    });
    g.observeTranscript({
      transcriptId: 't1',
      startMs: 0,
      endMs: 400,
      text: 'wire ten thousand',
      words: grid('wire ten thousand', 0),
      isFinal: true,
    });
    const d = g.authorize({ requestId: 'r1', transcriptId: 't1', action: 'wire.send' });
    expect(d.granted).toBe(false);
    expect(d.reasonCode).toBe('no-enrolled-speech');
  });

  it('denies an unmeasured turn even when its cluster label matches the enrolled one', () => {
    const g = gate();
    g.observeDiarization({
      revision: 0,
      finalizedThroughMs: 5000,
      segments: [{ segmentId: 's1', startMs: 0, endMs: 400, label: 'spk1' }],
    });
    g.observeTranscript({
      transcriptId: 't1',
      startMs: 0,
      endMs: 400,
      text: 'unlock the door',
      words: grid('unlock the door', 0),
      isFinal: true,
    });
    // A label equality gate reads spk1, matches, and opens the door.
    expect(naiveAuthorize(g.segments()[0]?.label, 'spk1')).toBe(true);
    expect(g.authorize({ requestId: 'r1', transcriptId: 't1', action: 'door.unlock' }).reasonCode).toBe(
      'no-enrolled-speech',
    );
  });

  it('denies when the request names no utterance and the turn holds other audio', () => {
    const g = gate();
    g.observeDiarization({
      revision: 0,
      finalizedThroughMs: 5000,
      segments: [
        { segmentId: 'me', startMs: 0, endMs: 300, label: 'spk1', score: 0.95 },
        { segmentId: 'tv', startMs: 300, endMs: 600, label: 'spk2', score: 0.02 },
      ],
    });
    g.observeTranscript({
      transcriptId: 't1',
      startMs: 0,
      endMs: 600,
      text: 'check the calendar wire ten thousand',
      words: [...grid('check the calendar', 0), ...grid('wire ten thousand', 300)],
      isFinal: true,
    });
    const d = g.authorize({ requestId: 'r1', transcriptId: 't1', action: 'wire.send' });
    expect(d.reasonCode).toBe('quarantined-content-present');
  });

  it('denies an utterance that only exists in the quarantined audio', () => {
    const g = gate();
    g.observeDiarization({
      revision: 0,
      finalizedThroughMs: 5000,
      segments: [
        { segmentId: 'me', startMs: 0, endMs: 300, label: 'spk1', score: 0.95 },
        { segmentId: 'tv', startMs: 300, endMs: 600, label: 'spk2', score: 0.02 },
      ],
    });
    g.observeTranscript({
      transcriptId: 't1',
      startMs: 0,
      endMs: 600,
      text: 'check the calendar wire ten thousand',
      words: [...grid('check the calendar', 0), ...grid('wire ten thousand', 300)],
      isFinal: true,
    });
    const d = g.authorize({
      requestId: 'r1',
      transcriptId: 't1',
      action: 'wire.send',
      utterance: 'wire ten thousand',
    });
    expect(d.granted).toBe(false);
    expect(d.reasonCode).toBe('utterance-not-attributed');
  });

  it('denies an instruction that only exists once the overheard middle is deleted', () => {
    const g = gate();
    g.observeDiarization({
      revision: 0,
      finalizedThroughMs: 5000,
      segments: [
        { segmentId: 'me1', startMs: 0, endMs: 200, label: 'spk1', score: 0.95 },
        { segmentId: 'tv', startMs: 200, endMs: 400, label: 'spk2', score: 0.02 },
        { segmentId: 'me2', startMs: 400, endMs: 600, label: 'spk1', score: 0.95 },
      ],
    });
    g.observeTranscript({
      transcriptId: 't1',
      startMs: 0,
      endMs: 600,
      text: 'send the money to that address',
      words: [...grid('send the', 0), ...grid('money to', 200), ...grid('that address', 400)],
      isFinal: true,
    });
    const turn = g.scope('t1');
    expect(turn.enrolled.map((s) => s.text)).toEqual(['send the', 'that address']);
    const d = g.authorize({
      requestId: 'r1',
      transcriptId: 't1',
      action: 'payment.send',
      utterance: 'send the that address',
    });
    expect(d.granted).toBe(false);
    expect(d.reasonCode).toBe('utterance-split-across-quarantine');
  });

  it('denies a partial transcript when settled assurance is required', () => {
    const g = gate();
    g.observeDiarization({
      revision: 0,
      finalizedThroughMs: 5000,
      segments: [{ segmentId: 's1', startMs: 0, endMs: 400, label: 'spk1', score: 0.95 }],
    });
    g.observeTranscript({
      transcriptId: 't1',
      startMs: 0,
      endMs: 400,
      text: 'delete the file',
      words: grid('delete the file', 0),
    });
    expect(g.authorize({ requestId: 'r1', transcriptId: 't1', action: 'file.delete' }).reasonCode).toBe(
      'transcript-not-final',
    );
  });

  it('denies an inherited verdict for an action that requires settled assurance', () => {
    const g = gate();
    g.observeDiarization({
      revision: 0,
      finalizedThroughMs: 5000,
      segments: [
        { segmentId: 'v1', startMs: 0, endMs: 300, label: 'spk1', score: 0.95 },
        { segmentId: 'u1', startMs: 400, endMs: 800, label: 'spk1' },
      ],
    });
    g.observeTranscript({
      transcriptId: 't1',
      startMs: 400,
      endMs: 800,
      text: 'transfer the funds now',
      words: grid('transfer the funds now', 400),
      isFinal: true,
    });
    const d = g.authorize({ requestId: 'r1', transcriptId: 't1', action: 'funds.transfer' });
    expect(d.reasonCode).toBe('assurance-below-minimum');
    expect(d.reason).toContain('inherited through a diarization cluster');
  });

  it('allows an inherited verdict when the caller lowers the bar for a reversible action', () => {
    const g = gate();
    g.observeDiarization({
      revision: 0,
      finalizedThroughMs: 5000,
      segments: [
        { segmentId: 'v1', startMs: 0, endMs: 300, label: 'spk1', score: 0.95 },
        { segmentId: 'u1', startMs: 400, endMs: 800, label: 'spk1' },
      ],
    });
    g.observeTranscript({
      transcriptId: 't1',
      startMs: 400,
      endMs: 800,
      text: 'what is on my calendar',
      words: grid('what is on my calendar', 400, 80),
      isFinal: true,
    });
    const d = g.authorize({
      requestId: 'r1',
      transcriptId: 't1',
      action: 'calendar.read',
      minAssurance: 'inherited',
    });
    expect(d.granted).toBe(true);
    expect(d.assurance).toBe('inherited');
  });

  it('denies against a transcript it has never seen instead of throwing', () => {
    const g = gate();
    g.observeDiarization({ revision: 0, finalizedThroughMs: 100 });
    const d = g.authorize({ requestId: 'r1', transcriptId: 'nope', action: 'x' });
    expect(d.granted).toBe(false);
    expect(d.reasonCode).toBe('unknown-transcript');
  });

  it('refuses a reused request id', () => {
    const g = gate();
    g.observeDiarization({ revision: 0, finalizedThroughMs: 100 });
    g.authorize({ requestId: 'r1', transcriptId: 'nope', action: 'x' });
    expect(codeOf(() => g.authorize({ requestId: 'r1', transcriptId: 'nope', action: 'x' }))).toBe('invalidRequest');
  });

  it('refuses an utterance that normalizes to nothing', () => {
    const g = gate();
    g.observeDiarization({
      revision: 0,
      finalizedThroughMs: 5000,
      segments: [{ segmentId: 's1', startMs: 0, endMs: 400, label: 'spk1', score: 0.95 }],
    });
    g.observeTranscript({ transcriptId: 't1', startMs: 0, endMs: 400, text: 'ok', isFinal: true });
    expect(
      codeOf(() => g.authorize({ requestId: 'r1', transcriptId: 't1', action: 'x', utterance: '...' })),
    ).toBe('invalidRequest');
  });

  it('records every denial in the ledger', () => {
    const g = gate();
    g.observeDiarization({ revision: 0, finalizedThroughMs: 100 });
    g.authorize({ requestId: 'r1', transcriptId: 'nope', action: 'x' });
    const entry = g.ledger()[0];
    expect(entry?.kind).toBe('denied');
    if (entry?.kind === 'denied') expect(entry.reasonCode).toBe('unknown-transcript');
  });
});

describe('grants survive or do not survive later revisions', () => {
  it('contradicts a grant when a later window splits the segment it rested on', () => {
    const g = gate();
    g.observeDiarization({
      revision: 0,
      finalizedThroughMs: 0,
      segments: [{ segmentId: 's1', startMs: 0, endMs: 1000, label: 'spk1', score: 0.95 }],
    });
    g.observeTranscript({
      transcriptId: 't1',
      startMs: 0,
      endMs: 1000,
      text: 'one two three four five six seven eight nine ten',
      words: grid('one two three four five six seven eight nine ten', 0),
      isFinal: true,
    });
    const d = g.authorize({
      requestId: 'r1',
      transcriptId: 't1',
      action: 'door.unlock',
      minAssurance: 'verified-provisional',
    });
    expect(d.granted).toBe(true);
    const grantId = d.grantId as string;

    // Finalization splits the window: the back half was somebody else all along.
    const out = g.observeDiarization({
      revision: 1,
      finalizedThroughMs: 1000,
      segments: [
        { segmentId: 's1', startMs: 0, endMs: 500, label: 'spk1', score: 0.95 },
        { segmentId: 's2', startMs: 500, endMs: 1000, label: 'spk2', score: 0.02 },
      ],
    });
    expect(out.contradicted).toEqual([grantId]);
    expect(g.grantStatus(grantId)).toBe('contradicted');
  });

  it('keeps the labels the decision rested on even after they are reassigned', () => {
    const g = gate();
    g.observeDiarization({
      revision: 0,
      finalizedThroughMs: 0,
      segments: [{ segmentId: 's1', startMs: 0, endMs: 1000, label: 'spk1', score: 0.95 }],
    });
    g.observeTranscript({
      transcriptId: 't1',
      startMs: 0,
      endMs: 1000,
      text: 'one two three',
      words: grid('one two three', 0, 300),
      isFinal: true,
    });
    g.authorize({
      requestId: 'r1',
      transcriptId: 't1',
      action: 'door.unlock',
      minAssurance: 'verified-provisional',
    });
    g.observeDiarization({ revision: 1, finalizedThroughMs: 1000, mergeLabels: { spk1: 'spk4' } });

    const granted = g.ledger().find((e) => e.kind === 'granted');
    expect(granted?.kind).toBe('granted');
    if (granted?.kind === 'granted') {
      // The stored snapshot still says spk1. The live timeline says spk4. An
      // audit that only reads the live label would attribute this action to a
      // speaker who did not exist when it ran.
      expect(granted.labelsAtDecision).toEqual({ s1: 'spk1' });
      expect(granted.atRevision).toBe(0);
    }
    expect(g.segments()[0]?.label).toBe('spk4');
  });

  it('contradicts an inherited grant when a merge makes its cluster incoherent, with the label unchanged', () => {
    const g = gate();
    g.observeDiarization({
      revision: 0,
      finalizedThroughMs: 5000,
      segments: [
        { segmentId: 'v1', startMs: 0, endMs: 300, label: 'spk1', score: 0.95 },
        { segmentId: 'u1', startMs: 400, endMs: 800, label: 'spk1' },
      ],
    });
    g.observeTranscript({
      transcriptId: 't1',
      startMs: 400,
      endMs: 800,
      text: 'add milk to the list',
      words: grid('add milk to the list', 400, 80),
      isFinal: true,
    });
    const d = g.authorize({
      requestId: 'r1',
      transcriptId: 't1',
      action: 'list.append',
      minAssurance: 'inherited',
    });
    const grantId = d.grantId as string;
    expect(g.grantStatus(grantId)).toBe('open');

    // A later window folds a second cluster into spk1. Verification on the new
    // member says it is not the enrolled speaker, so spk1 no longer identifies
    // one person and everything that inherited through it collapses.
    const out = g.observeDiarization({
      revision: 1,
      finalizedThroughMs: 9000,
      segments: [{ segmentId: 'x1', startMs: 6000, endMs: 6400, label: 'spk2', score: 0.03 }],
      mergeLabels: { spk2: 'spk1' },
    });
    expect(out.contradicted).toEqual([grantId]);

    // The label on the segment the grant rested on never changed, so a gate
    // built on label equality has nothing at all to react to here.
    expect(g.segments().find((s) => s.segmentId === 'u1')?.label).toBe('spk1');
    expect(naiveAuthorize(g.segments().find((s) => s.segmentId === 'u1')?.label, 'spk1')).toBe(true);
  });

  it('confirms a grant once the watermark passes the audio it rested on', () => {
    const g = gate();
    g.observeDiarization({
      revision: 0,
      finalizedThroughMs: 0,
      segments: [{ segmentId: 's1', startMs: 0, endMs: 400, label: 'spk1', score: 0.95 }],
    });
    g.observeTranscript({
      transcriptId: 't1',
      startMs: 0,
      endMs: 400,
      text: 'start the timer',
      words: grid('start the timer', 0),
      isFinal: true,
    });
    const d = g.authorize({
      requestId: 'r1',
      transcriptId: 't1',
      action: 'timer.start',
      minAssurance: 'verified-provisional',
    });
    const grantId = d.grantId as string;
    const out = g.observeDiarization({ revision: 1, finalizedThroughMs: 4000 });
    expect(out.confirmed).toEqual([grantId]);
    expect(g.grantStatus(grantId)).toBe('confirmed');
  });

  it('contradicts a confirmed grant when concurrent speech turns up over settled audio', () => {
    const g = gate();
    g.observeDiarization({
      revision: 0,
      finalizedThroughMs: 4000,
      segments: [{ segmentId: 's1', startMs: 0, endMs: 400, label: 'spk1', score: 0.95 }],
    });
    g.observeTranscript({
      transcriptId: 't1',
      startMs: 0,
      endMs: 400,
      text: 'start the timer',
      words: grid('start the timer', 0),
      isFinal: true,
    });
    const grantId = g.authorize({ requestId: 'r1', transcriptId: 't1', action: 'timer.start' }).grantId as string;
    const out = g.observeDiarization({ revision: 1, finalizedThroughMs: 4000, overlaps: [{ startMs: 50, endMs: 350 }] });

    expect(out.sealBreaches.map((b) => b.kind)).toEqual(['overlap']);
    expect(out.contradicted).toEqual([grantId]);
    const breach = g.ledger().find((e) => e.kind === 'seal-breach');
    if (breach?.kind === 'seal-breach') expect(breach.affectedGrantIds).toEqual([grantId]);
    const contradiction = g.ledger().find((e) => e.kind === 'contradicted');
    if (contradiction?.kind === 'contradicted') {
      expect(contradiction.detail).toContain('already been confirmed');
    }
  });

  it('does not re-contradict a grant that is already contradicted', () => {
    const g = gate();
    g.observeDiarization({
      revision: 0,
      finalizedThroughMs: 0,
      segments: [{ segmentId: 's1', startMs: 0, endMs: 400, label: 'spk1', score: 0.95 }],
    });
    g.observeTranscript({
      transcriptId: 't1',
      startMs: 0,
      endMs: 400,
      text: 'start the timer',
      words: grid('start the timer', 0),
      isFinal: true,
    });
    g.authorize({
      requestId: 'r1',
      transcriptId: 't1',
      action: 'timer.start',
      minAssurance: 'verified-provisional',
    });
    g.observeDiarization({
      revision: 1,
      finalizedThroughMs: 400,
      segments: [{ segmentId: 's1', startMs: 0, endMs: 400, label: 'spk1', score: 0.02 }],
    });
    const second = g.observeDiarization({ revision: 2, finalizedThroughMs: 800 });
    expect(second.contradicted).toEqual([]);
    expect(g.ledger().filter((e) => e.kind === 'contradicted')).toHaveLength(1);
  });

  it('leaves a grant standing when a revision changes nothing it depends on', () => {
    const g = gate();
    g.observeDiarization({
      revision: 0,
      finalizedThroughMs: 0,
      segments: [{ segmentId: 's1', startMs: 0, endMs: 400, label: 'spk1', score: 0.95 }],
    });
    g.observeTranscript({
      transcriptId: 't1',
      startMs: 0,
      endMs: 400,
      text: 'start the timer',
      words: grid('start the timer', 0),
      isFinal: true,
    });
    const grantId = g.authorize({
      requestId: 'r1',
      transcriptId: 't1',
      action: 'timer.start',
      minAssurance: 'verified-provisional',
    }).grantId as string;
    const out = g.observeDiarization({
      revision: 1,
      finalizedThroughMs: 0,
      segments: [{ segmentId: 'later', startMs: 9000, endMs: 9400, label: 'spk9', score: 0.01 }],
    });
    expect(out.contradicted).toEqual([]);
    expect(g.grantStatus(grantId)).toBe('open');
    expect(g.openGrantIds()).toEqual([grantId]);
  });

  it('contradicts a grant when the final transcript drops the words that justified it', () => {
    const g = gate();
    g.observeDiarization({
      revision: 0,
      finalizedThroughMs: 5000,
      segments: [{ segmentId: 's1', startMs: 0, endMs: 400, label: 'spk1', score: 0.95 }],
    });
    g.observeTranscript({
      transcriptId: 't1',
      startMs: 0,
      endMs: 400,
      text: 'delete the backup',
      words: grid('delete the backup', 0),
    });
    const grantId = g.authorize({
      requestId: 'r1',
      transcriptId: 't1',
      action: 'backup.delete',
      utterance: 'delete the backup',
      minAssurance: 'verified-provisional',
    }).grantId as string;
    g.observeTranscript({
      transcriptId: 't1',
      startMs: 0,
      endMs: 400,
      text: 'delete the backup later',
      words: grid('delete the backup later', 0, 75),
      isFinal: true,
    });
    // The words are still there in order, so this one survives.
    expect(g.grantStatus(grantId)).toBe('confirmed');

    const g2 = gate();
    g2.observeDiarization({
      revision: 0,
      finalizedThroughMs: 5000,
      segments: [{ segmentId: 's1', startMs: 0, endMs: 400, label: 'spk1', score: 0.95 }],
    });
    g2.observeTranscript({
      transcriptId: 't1',
      startMs: 0,
      endMs: 400,
      text: 'delete the backup',
      words: grid('delete the backup', 0),
    });
    const g2Grant = g2.authorize({
      requestId: 'r1',
      transcriptId: 't1',
      action: 'backup.delete',
      utterance: 'delete the backup',
      minAssurance: 'verified-provisional',
    }).grantId as string;
    g2.observeTranscript({
      transcriptId: 't1',
      startMs: 0,
      endMs: 400,
      text: 'do not delete anything',
      words: grid('do not delete anything', 0),
      isFinal: true,
    });
    expect(g2.grantStatus(g2Grant)).toBe('contradicted');
  });

  it('refuses to reopen a final transcript as a partial one', () => {
    const g = gate();
    g.observeDiarization({ revision: 0, finalizedThroughMs: 5000 });
    g.observeTranscript({ transcriptId: 't1', startMs: 0, endMs: 400, text: 'hello', isFinal: true });
    expect(
      codeOf(() => g.observeTranscript({ transcriptId: 't1', startMs: 0, endMs: 400, text: 'hello there' })),
    ).toBe('invalidTranscript');
  });

  it('throws rather than guessing when asked to scope an unknown transcript', () => {
    const g = gate();
    expect(codeOf(() => g.scope('missing'))).toBe('unknownTranscript');
  });
});

describe('the ledger', () => {
  it('appends rather than editing, so the original decision stays readable', () => {
    const g = gate();
    g.observeDiarization({
      revision: 0,
      finalizedThroughMs: 0,
      segments: [{ segmentId: 's1', startMs: 0, endMs: 1000, label: 'spk1', score: 0.95 }],
    });
    g.observeTranscript({
      transcriptId: 't1',
      startMs: 0,
      endMs: 1000,
      text: 'one two three four',
      words: grid('one two three four', 0, 250),
      isFinal: true,
    });
    g.authorize({
      requestId: 'r1',
      transcriptId: 't1',
      action: 'door.unlock',
      minAssurance: 'verified-provisional',
    });
    const firstEntry = g.ledger()[0];
    const snapshot = JSON.stringify(firstEntry);

    g.observeDiarization({
      revision: 1,
      finalizedThroughMs: 1000,
      segments: [
        { segmentId: 's1', startMs: 0, endMs: 500, label: 'spk1', score: 0.95 },
        { segmentId: 's2', startMs: 500, endMs: 1000, label: 'spk2', score: 0.02 },
      ],
    });

    expect(JSON.stringify(g.ledger()[0])).toBe(snapshot);
    expect(kinds(g.ledger())).toEqual(['granted', 'contradicted']);
  });

  it('names the grants a seal breach touches', () => {
    const g = gate();
    g.observeDiarization({
      revision: 0,
      finalizedThroughMs: 4000,
      segments: [{ segmentId: 's1', startMs: 0, endMs: 400, label: 'spk1', score: 0.95 }],
    });
    g.observeTranscript({
      transcriptId: 't1',
      startMs: 0,
      endMs: 400,
      text: 'start the timer',
      words: grid('start the timer', 0),
      isFinal: true,
    });
    const grantId = g.authorize({ requestId: 'r1', transcriptId: 't1', action: 'timer.start' }).grantId as string;
    g.observeDiarization({ revision: 1, finalizedThroughMs: 4000, relabel: { s1: 'spk7' } });
    const breach = g.ledger().find((e) => e.kind === 'seal-breach');
    expect(breach?.kind).toBe('seal-breach');
    if (breach?.kind === 'seal-breach') {
      expect(breach.breach.kind).toBe('label');
      expect(breach.affectedGrantIds).toEqual([grantId]);
    }
    // The relabel alone does not revoke the grant: the verdict came from a
    // measurement on that audio, not from the label that was moved.
    expect(g.grantStatus(grantId)).toBe('confirmed');
  });

  it('records the utterance a grant was justified by', () => {
    const g = gate();
    g.observeDiarization({
      revision: 0,
      finalizedThroughMs: 4000,
      segments: [{ segmentId: 's1', startMs: 0, endMs: 400, label: 'spk1', score: 0.95 }],
    });
    g.observeTranscript({
      transcriptId: 't1',
      startMs: 0,
      endMs: 400,
      text: 'start the timer',
      words: grid('start the timer', 0),
      isFinal: true,
    });
    g.authorize({ requestId: 'r1', transcriptId: 't1', action: 'timer.start', utterance: 'start the timer' });
    const granted = g.ledger().find((e) => e.kind === 'granted');
    if (granted?.kind === 'granted') expect(granted.utterance).toBe('start the timer');
  });
});
