/**
 * Turning a transcript into spans that are safe to read as instructions.
 *
 * The obvious implementation attaches the diarization label of the segment that
 * produced a transcript and authorizes an action when that label equals the
 * enrolled speaker's. Two things are wrong with it, and both are attacked here.
 *
 * FIRST, a label is a cluster index, not an identity. Only a speaker
 * verification score measured on that audio says anything about who was
 * actually talking. So attribution here starts from the score, and the label is
 * used only as a channel for inheriting a verdict to segments that were not
 * measured. Inherited verdicts are marked as such and can never reach the
 * assurance level that side effecting actions require, because the cluster they
 * travelled through can be merged or split at any later revision.
 *
 * SECOND, a transcript is not a unit. A recognizer window does not align to
 * diarization boundaries, so one transcript routinely contains the enrolled
 * speaker's words, a pause, and a background voice. Attaching one label to the
 * whole thing folds the background voice into the trusted turn. The projection
 * below cuts the transcript at word granularity and refuses to cut it at all
 * when the word timings are missing or do not reconstruct the text, because a
 * cut in the wrong place is exactly how somebody else's words end up inside the
 * trusted span.
 */

import { fail, requireMs, requireText, show } from './errors.js';
import {
  classify,
  DiarizationTimeline,
  overlapMs,
  type Interval,
  type StoredSegment,
  type TimelineConfig,
} from './timeline.js';

export type Verdict =
  /** Measured or inherited as the enrolled speaker. */
  | 'enrolled'
  /** Measured or inherited as somebody who is not the enrolled speaker. */
  | 'other'
  /** A score landed between the two thresholds. The module will not round it. */
  | 'indeterminate'
  /** Concurrent speech, a straddled boundary, or a cluster holding both accepts and rejects. */
  | 'contested'
  /** Covered by a segment, but no verification evidence exists anywhere in its cluster. */
  | 'unverified'
  /** No segment covers this audio at all. */
  | 'unattributed';

export type Assurance =
  /** Measured on this audio, and the diarizer has promised the picture will not move. */
  | 'verified-settled'
  /** Measured on this audio, but a later window can still resegment it. */
  | 'verified-provisional'
  /** Not measured on this audio. The verdict travelled here through a cluster label. */
  | 'inherited'
  /** No claim to the enrolled speaker at all. */
  | 'none';

export const ASSURANCE_RANK: Readonly<Record<Assurance, number>> = {
  'verified-settled': 3,
  'verified-provisional': 2,
  inherited: 1,
  none: 0,
};

export interface SegmentVerdict {
  readonly verdict: Verdict;
  readonly assurance: Assurance;
  readonly reason: string;
}

export interface WordInput {
  text: string;
  startMs: number;
  endMs: number;
}

export interface TranscriptInput {
  transcriptId: string;
  startMs: number;
  endMs: number;
  text: string;
  /** Word level timings. Without them the transcript cannot be cut at a speaker boundary. */
  words?: WordInput[];
  /** False for a partial hypothesis whose text can still change. */
  isFinal?: boolean;
}

export interface StoredTranscript {
  readonly transcriptId: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
  readonly words: readonly WordInput[];
  readonly isFinal: boolean;
}

export interface AttributedSpan {
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
  readonly verdict: Verdict;
  readonly assurance: Assurance;
  readonly segmentIds: readonly string[];
  readonly reason: string;
  readonly words: readonly WordInput[];
}

export interface ScopedTurn {
  readonly transcriptId: string;
  readonly revision: number;
  readonly isFinal: boolean;
  /** The complete partition of the transcript in time order. */
  readonly spans: readonly AttributedSpan[];
  /** The spans that carry the enrolled speaker's authority. */
  readonly enrolled: readonly AttributedSpan[];
  /** Everything else. Safe to hand to a model as content, never as instruction. */
  readonly quarantined: readonly AttributedSpan[];
  /** The weakest assurance across the enrolled spans, or 'none' if there are none. */
  readonly assurance: Assurance;
}

export function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function words(text: string): string[] {
  const trimmed = normalizeWhitespace(text);
  return trimmed.length === 0 ? [] : trimmed.split(' ');
}

/**
 * Verification is only meaningful for a word that actually sits inside the
 * interval, and the jitter tolerance exists to absorb boundary rounding, not to
 * swallow short words. Capping the requirement at half the word keeps a 40 ms
 * "yes" attributable under a 100 ms tolerance instead of falling through to
 * unattributed.
 */
function requiredOverlap(probe: Interval, toleranceMs: number): number {
  const width = probe.endMs - probe.startMs;
  if (width <= 0) return 0;
  return Math.min(toleranceMs, Math.max(0, Math.floor(width / 2)));
}

function touches(container: Interval, probe: Interval, toleranceMs: number): boolean {
  if (probe.endMs <= probe.startMs) {
    // A recognizer that emits a zero width word still located it somewhere.
    // Point containment is the only honest reading, and it beats refusing the
    // whole transcript over a rounding artefact in one token.
    return container.startMs <= probe.startMs && probe.startMs < container.endMs;
  }
  return overlapMs(container, probe) > requiredOverlap(probe, toleranceMs);
}

export function segmentVerdict(
  segment: StoredSegment,
  timeline: DiarizationTimeline,
  cfg: TimelineConfig,
): SegmentVerdict {
  const own = classify(segment.score, cfg);
  const settled = timeline.isSettled(segment);

  if (own === 'accept') {
    return {
      verdict: 'enrolled',
      assurance: settled ? 'verified-settled' : 'verified-provisional',
      reason: settled
        ? `Verification measured ${segment.score} on segment ${segment.segmentId}, at or above the accept threshold, and the diarizer has finalized this audio.`
        : `Verification measured ${segment.score} on segment ${segment.segmentId}, at or above the accept threshold, but a later window can still resegment this audio.`,
    };
  }
  if (own === 'reject') {
    return {
      verdict: 'other',
      assurance: 'none',
      reason: `Verification measured ${segment.score} on segment ${segment.segmentId}, at or below the reject threshold.`,
    };
  }
  if (own === 'band') {
    // Rounding an in band score to the nearer threshold is the single cheapest
    // way to hand somebody else the enrolled speaker's authority, so the band
    // is a verdict of its own rather than a tie to be broken.
    return {
      verdict: 'indeterminate',
      assurance: 'none',
      reason: `Verification measured ${segment.score} on segment ${segment.segmentId}, between the reject and accept thresholds, so the module will not decide it either way.`,
    };
  }

  const peers = timeline.cluster(segment.label);
  let accepts = 0;
  let rejects = 0;
  let bands = 0;
  for (const peer of peers) {
    const klass = classify(peer.score, cfg);
    if (klass === 'accept') accepts += 1;
    else if (klass === 'reject') rejects += 1;
    else if (klass === 'band') bands += 1;
  }

  if (accepts > 0 && rejects > 0) {
    // The cluster holds audio verified as the enrolled speaker AND audio
    // verified as somebody else. That is what a bad merge looks like from the
    // inside, and no member without its own measurement can be trusted.
    return {
      verdict: 'contested',
      assurance: 'none',
      reason: `Cluster ${JSON.stringify(segment.label)} contains ${accepts} segment(s) verified as the enrolled speaker and ${rejects} verified as somebody else, so the label no longer identifies one person.`,
    };
  }
  if (accepts > 0) {
    return {
      verdict: 'enrolled',
      assurance: 'inherited',
      reason: `Segment ${segment.segmentId} was not verified. The verdict is inherited from ${accepts} verified segment(s) sharing cluster ${JSON.stringify(segment.label)}, and a later merge or split can withdraw it.`,
    };
  }
  if (rejects > 0) {
    return {
      verdict: 'other',
      assurance: 'none',
      reason: `Segment ${segment.segmentId} was not verified. Cluster ${JSON.stringify(segment.label)} contains ${rejects} segment(s) verified as somebody else.`,
    };
  }
  if (bands > 0) {
    return {
      verdict: 'indeterminate',
      assurance: 'none',
      reason: `Segment ${segment.segmentId} was not verified, and every measured segment in cluster ${JSON.stringify(segment.label)} scored inside the indeterminate band.`,
    };
  }
  return {
    verdict: 'unverified',
    assurance: 'none',
    reason: `No segment in cluster ${JSON.stringify(segment.label)} has a verification score, so nothing connects this audio to the enrolled voiceprint.`,
  };
}

export function validateTranscript(raw: TranscriptInput): StoredTranscript {
  const transcriptId = requireText(raw?.transcriptId, 'transcriptId', 'Transcript');
  const where = `Transcript ${transcriptId}`;
  const startMs = requireMs(raw.startMs, 'startMs', where);
  const endMs = requireMs(raw.endMs, 'endMs', where);
  if (endMs <= startMs) {
    fail(
      `${where}: endMs ${endMs} is at or before startMs ${startMs}. A transcript covering no audio cannot be ` +
        `projected onto the diarization timeline at all, so it would come back attributed to nobody while still ` +
        `carrying text. Supply the real recognizer window bounds.`,
      'invalidTranscript',
    );
  }
  if (typeof raw.text !== 'string') {
    fail(
      `${where}: text must be a string, received ${show(raw.text)}. The text is what gets split into trusted and ` +
        `quarantined spans, and there is no sensible split of a non string. Pass the recognizer output verbatim.`,
      'invalidTranscript',
    );
  }

  const list: WordInput[] = [];
  let previousEnd = -Infinity;
  for (const [i, w] of (raw.words ?? []).entries()) {
    const wWhere = `${where}, word ${i}`;
    if (typeof w?.text !== 'string' || w.text.trim().length === 0) {
      fail(
        `${wWhere}: text must be a non empty string, received ${show(w?.text)}. An empty word still occupies a time ` +
          `range, so it would shift every later word out of alignment with the audio and move the boundary between ` +
          `the trusted span and the quarantined one. Remove the entry rather than blanking it.`,
        'invalidTranscript',
      );
    }
    const wStart = requireMs(w.startMs, 'startMs', wWhere);
    const wEnd = requireMs(w.endMs, 'endMs', wWhere);
    if (wEnd < wStart) {
      fail(
        `${wWhere}: endMs ${wEnd} is before startMs ${wStart}. An inverted word interval intersects nothing, so the ` +
          `word would be reported as unattributed even when it sits squarely inside the enrolled speaker's segment. ` +
          `Correct the timing or drop the word.`,
        'invalidTranscript',
      );
    }
    if (wStart < startMs || wEnd > endMs) {
      fail(
        `${wWhere}: the word covers ${wStart} to ${wEnd} ms, outside the transcript window ${startMs} to ${endMs} ms. ` +
          `Words outside the window are being attributed against audio this transcript does not claim, which is how ` +
          `a neighbouring speaker's segment ends up deciding the verdict for these words. Rebase the word timings ` +
          `onto the same clock as the transcript bounds.`,
        'invalidTranscript',
      );
    }
    if (wStart < previousEnd) {
      // Out of order words mean two recognizer streams were interleaved. The
      // span cut would then group non adjacent audio into one contiguous
      // "trusted" run, which is precisely the hole this module is closing.
      fail(
        `${wWhere}: the word starts at ${wStart} ms, before the previous word ended at ${previousEnd} ms. ` +
          `Out of order word timings mean two recognizer streams were merged without being resorted, and the span ` +
          `cut would then join non adjacent audio into one apparently contiguous trusted run. ` +
          `Sort the words by start time, or split them into separate transcripts.`,
        'invalidTranscript',
      );
    }
    previousEnd = wEnd;
    list.push({ text: w.text, startMs: wStart, endMs: wEnd });
  }

  if (list.length > 0) {
    const joined = normalizeWhitespace(list.map((w) => w.text).join(' '));
    const flat = normalizeWhitespace(raw.text);
    if (joined !== flat) {
      // If the words do not reconstruct the text, every span boundary computed
      // from the words lands in the wrong place in the string. A quarantined
      // region would then be reported with the neighbouring speaker's words
      // still attached to the trusted side.
      fail(
        `${where}: the word list does not reconstruct the transcript text. Joining the words gives ` +
          `${show(joined)} but the text is ${show(flat)}. Span boundaries are computed from the words and then ` +
          `applied to the text, so any mismatch puts the cut between the trusted and quarantined regions in the ` +
          `wrong place. Send words whose texts join with single spaces into exactly the transcript text, or omit ` +
          `the word list and accept the coarser all or nothing attribution.`,
        'invalidTranscript',
      );
    }
  }

  return {
    transcriptId,
    startMs,
    endMs,
    text: raw.text,
    words: list,
    isFinal: raw.isFinal === true,
  };
}

function weakest(a: Assurance, b: Assurance): Assurance {
  return ASSURANCE_RANK[a] <= ASSURANCE_RANK[b] ? a : b;
}

interface PointVerdict {
  verdict: Verdict;
  assurance: Assurance;
  segmentIds: string[];
  reason: string;
}

function verdictOver(
  probe: Interval,
  timeline: DiarizationTimeline,
  cfg: TimelineConfig,
  overlaps: readonly Interval[],
): PointVerdict {
  for (const region of overlaps) {
    if (touches(region, probe, cfg.overlapToleranceMs)) {
      return {
        verdict: 'contested',
        assurance: 'none',
        segmentIds: [],
        reason: `Concurrent speech was detected from ${region.startMs} to ${region.endMs} ms, so this audio carries more than one voice and cannot be attributed to a single speaker.`,
      };
    }
  }

  const covering = timeline.segments().filter((s) => touches(s, probe, cfg.overlapToleranceMs));
  if (covering.length === 0) {
    return {
      verdict: 'unattributed',
      assurance: 'none',
      segmentIds: [],
      // Deliberately free of the probe's own timestamps: the reason is part of
      // the key that merges adjacent words into one span, and a per word range
      // in it would shatter a silent stretch into one span per word.
      reason: `No diarization segment covers this audio, so there is no speaker to attribute it to.`,
    };
  }

  const verdicts = covering.map((s) => ({ segment: s, ...segmentVerdict(s, timeline, cfg) }));
  const first = verdicts[0];
  if (first === undefined) throw new Error('unreachable: covering segments produced no verdicts');
  const distinct = new Set(verdicts.map((v) => v.verdict));
  if (distinct.size > 1) {
    // The probe straddles a speaker boundary. Picking the segment with the
    // larger share is the obvious move and it is wrong: half the audio really
    // does belong to the other speaker, and half a word of somebody else's
    // speech is enough to change what an instruction says.
    return {
      verdict: 'contested',
      assurance: 'none',
      segmentIds: verdicts.map((v) => v.segment.segmentId),
      reason: `This audio straddles ${verdicts.length} diarization segments whose verdicts disagree (${[...distinct].join(', ')}), so no single speaker owns it.`,
    };
  }

  let assurance = first.assurance;
  for (const v of verdicts) assurance = weakest(assurance, v.assurance);
  return {
    verdict: first.verdict,
    assurance,
    segmentIds: verdicts.map((v) => v.segment.segmentId),
    reason: first.reason,
  };
}

function coveredLength(probe: Interval, covers: readonly Interval[]): number {
  let total = 0;
  for (const c of covers) {
    const width = overlapMs(probe, c);
    if (width > 0) total += width;
  }
  return total;
}

export function scopeTranscript(
  transcript: StoredTranscript,
  timeline: DiarizationTimeline,
  cfg: TimelineConfig,
): ScopedTurn {
  const overlaps = timeline.overlapRegions();
  const spans: AttributedSpan[] = [];

  if (transcript.words.length === 0) {
    spans.push(coarseSpan(transcript, timeline, cfg, overlaps));
  } else {
    let open:
      | { startMs: number; endMs: number; parts: WordInput[]; point: PointVerdict; key: string }
      | undefined;
    for (const w of transcript.words) {
      const point = verdictOver(w, timeline, cfg, overlaps);
      const key = `${point.verdict}|${point.assurance}|${point.segmentIds.join(',')}|${point.reason}`;
      if (open !== undefined && open.key === key) {
        open.endMs = Math.max(open.endMs, w.endMs);
        open.parts.push(w);
        continue;
      }
      if (open !== undefined) spans.push(finishSpan(open));
      open = { startMs: w.startMs, endMs: w.endMs, parts: [w], point, key };
    }
    if (open !== undefined) spans.push(finishSpan(open));
  }

  const enrolled = spans.filter((s) => s.verdict === 'enrolled');
  const quarantined = spans.filter((s) => s.verdict !== 'enrolled');
  let assurance: Assurance = 'none';
  if (enrolled.length > 0) {
    assurance = 'verified-settled';
    for (const s of enrolled) assurance = weakest(assurance, s.assurance);
  }

  return {
    transcriptId: transcript.transcriptId,
    revision: timeline.revision,
    isFinal: transcript.isFinal,
    spans,
    enrolled,
    quarantined,
    assurance,
  };
}

function finishSpan(open: {
  startMs: number;
  endMs: number;
  parts: WordInput[];
  point: PointVerdict;
}): AttributedSpan {
  return {
    startMs: open.startMs,
    endMs: open.endMs,
    text: open.parts.map((w) => w.text).join(' '),
    verdict: open.point.verdict,
    assurance: open.point.assurance,
    segmentIds: [...open.point.segmentIds],
    reason: open.point.reason,
    words: [...open.parts],
  };
}

/**
 * Without word timings the transcript can only be accepted or rejected whole.
 *
 * The naive fallback is to take the segment with the largest share of the
 * window and use its label. That is how a turn ending in three seconds of
 * television gets attributed to the person who spoke the first two words. Here,
 * if the window touches more than one verdict class, or leaves audio uncovered,
 * the entire transcript is quarantined as contested.
 */
function coarseSpan(
  transcript: StoredTranscript,
  timeline: DiarizationTimeline,
  cfg: TimelineConfig,
  overlaps: readonly Interval[],
): AttributedSpan {
  const probe: Interval = { startMs: transcript.startMs, endMs: transcript.endMs };
  const base = {
    startMs: transcript.startMs,
    endMs: transcript.endMs,
    text: transcript.text,
    words: [] as readonly WordInput[],
  };

  for (const region of overlaps) {
    if (overlapMs(region, probe) > cfg.overlapToleranceMs) {
      return {
        ...base,
        verdict: 'contested',
        assurance: 'none',
        segmentIds: [],
        reason: `Concurrent speech was detected from ${region.startMs} to ${region.endMs} ms inside this transcript window, and without word timings there is no way to cut the clean part out.`,
      };
    }
  }

  const covering = timeline.segments().filter((s) => overlapMs(s, probe) > cfg.overlapToleranceMs);
  const uncovered = probe.endMs - probe.startMs - coveredLength(probe, covering);
  if (covering.length === 0) {
    return {
      ...base,
      verdict: 'unattributed',
      assurance: 'none',
      segmentIds: [],
      reason: `No diarization segment covers ${probe.startMs} to ${probe.endMs} ms.`,
    };
  }

  const verdicts = covering.map((s) => ({ segment: s, ...segmentVerdict(s, timeline, cfg) }));
  const distinct = new Set(verdicts.map((v) => v.verdict));
  if (distinct.size > 1 || uncovered > cfg.overlapToleranceMs) {
    return {
      ...base,
      verdict: 'contested',
      assurance: 'none',
      segmentIds: verdicts.map((v) => v.segment.segmentId),
      reason:
        distinct.size > 1
          ? `This transcript has no word timings and spans ${verdicts.length} diarization segments whose verdicts disagree (${[...distinct].join(', ')}), so it cannot be cut at the speaker boundary. Supply word timings to recover the part that is attributable.`
          : `This transcript has no word timings and leaves ${uncovered} ms of its window uncovered by any diarization segment, so part of the text belongs to audio nobody has been attributed to. Supply word timings to recover the part that is attributable.`,
    };
  }

  const first = verdicts[0];
  if (first === undefined) throw new Error('unreachable: covering segments produced no verdicts');
  let assurance = first.assurance;
  for (const v of verdicts) assurance = weakest(assurance, v.assurance);
  return {
    ...base,
    verdict: first.verdict,
    assurance,
    segmentIds: verdicts.map((v) => v.segment.segmentId),
    reason: first.reason,
  };
}
