/**
 * The gate itself: turns in, decisions out, and an append only ledger that
 * never rewrites what was believed at the moment a tool ran.
 *
 * The failure this is built against is not a wrong answer, it is a wrong
 * RECORD. A gate that stores "segment 7, speaker 1, authorized" and then lets a
 * later diarization revision move segment 7 into speaker 2 produces an audit
 * trail showing an action attributed to somebody who never spoke it, with no
 * trace that the attribution ever changed. So every grant here carries a
 * snapshot of the labels, the revision, and the evidence it was decided under,
 * and every later revision either confirms it or writes a contradiction next to
 * it. Nothing already written is edited.
 */

import { fail, requireText, show } from './errors.js';
import {
  ASSURANCE_RANK,
  scopeTranscript,
  validateTranscript,
  words as splitWords,
  type Assurance,
  type AttributedSpan,
  type ScopedTurn,
  type StoredTranscript,
  type TranscriptInput,
} from './attribution.js';
import {
  DiarizationTimeline,
  overlapMs,
  type DiarizationUpdate,
  type Interval,
  type SealBreach,
  type StoredSegment,
  type TimelineConfig,
} from './timeline.js';

export interface GateConfig {
  /** Identifier for the enrolled speaker. Used in messages and in the ledger. */
  enrolledSpeakerId: string;
  /** Verification score at or above which a segment counts as the enrolled speaker. */
  acceptAbove: number;
  /** Verification score at or below which a segment counts as somebody else. */
  rejectBelow: number;
  /** Boundary jitter absorbed before two intervals count as overlapping. Defaults to 20 ms. */
  overlapToleranceMs?: number;
}

export type DenialCode =
  | 'unknown-transcript'
  | 'no-enrolled-speech'
  | 'quarantined-content-present'
  | 'assurance-below-minimum'
  | 'transcript-not-final'
  | 'utterance-not-attributed'
  | 'utterance-split-across-quarantine';

export interface AuthorizeRequest {
  /** Caller supplied, unique. It is the join key between the ledger and the caller's own logs. */
  requestId: string;
  transcriptId: string;
  /** What is about to happen. Recorded verbatim. */
  action: string;
  /**
   * The exact words the caller believes authorized this action. Strongly
   * recommended: without it the gate has to require that the whole transcript
   * is the enrolled speaker, because it cannot tell which part was acted on.
   */
  utterance?: string;
  /** Minimum assurance required. Defaults to 'verified-settled'. */
  minAssurance?: Assurance;
}

export interface Basis {
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
  readonly segmentIds: readonly string[];
}

export interface Decision {
  readonly requestId: string;
  readonly granted: boolean;
  readonly reason: string;
  readonly reasonCode: DenialCode | 'granted';
  readonly grantId?: string;
  readonly assurance: Assurance;
  readonly basis: readonly Basis[];
  readonly atRevision: number;
}

export type LedgerEntry =
  | {
      readonly kind: 'granted';
      readonly grantId: string;
      readonly requestId: string;
      readonly action: string;
      readonly transcriptId: string;
      readonly atRevision: number;
      readonly assurance: Assurance;
      readonly minAssurance: Assurance;
      readonly basis: readonly Basis[];
      /** Snapshot of the diarization labels the decision rested on. Never rewritten. */
      readonly labelsAtDecision: Readonly<Record<string, string>>;
      readonly utterance?: string;
    }
  | {
      readonly kind: 'denied';
      readonly requestId: string;
      readonly action: string;
      readonly transcriptId: string;
      readonly atRevision: number;
      readonly reason: string;
      readonly reasonCode: DenialCode;
    }
  | {
      readonly kind: 'confirmed';
      readonly grantId: string;
      readonly atRevision: number;
      readonly detail: string;
    }
  | {
      readonly kind: 'contradicted';
      readonly grantId: string;
      readonly atRevision: number;
      readonly detail: string;
      readonly labelsNow: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: 'seal-breach';
      readonly atRevision: number;
      readonly breach: SealBreach;
      readonly affectedGrantIds: readonly string[];
    };

export interface ObserveOutcome {
  readonly revision: number;
  readonly finalizedThroughMs: number;
  readonly sealBreaches: readonly SealBreach[];
  readonly confirmed: readonly string[];
  readonly contradicted: readonly string[];
}

interface GrantRecord {
  readonly grantId: string;
  readonly requestId: string;
  readonly action: string;
  readonly transcriptId: string;
  readonly minAssurance: Assurance;
  readonly utterance: string | undefined;
  readonly basis: readonly Basis[];
  readonly decidedAtRevision: number;
  status: 'open' | 'confirmed' | 'contradicted';
}

function resolveConfig(cfg: GateConfig): { enrolledSpeakerId: string; timeline: TimelineConfig } {
  const enrolledSpeakerId = requireText(cfg?.enrolledSpeakerId, 'enrolledSpeakerId', 'Gate configuration');
  const { acceptAbove, rejectBelow } = cfg;
  if (typeof acceptAbove !== 'number' || !Number.isFinite(acceptAbove)) {
    fail(
      `Gate configuration: acceptAbove must be a finite number, received ${show(acceptAbove)}. ` +
        `Every attribution in this module is decided by comparing a verification score against this threshold, and ` +
        `a non finite threshold makes that comparison false for every score, so nothing would ever be attributed to ` +
        `the enrolled speaker. Set it from your verifier's calibration.`,
      'badConfig',
    );
  }
  if (typeof rejectBelow !== 'number' || !Number.isFinite(rejectBelow)) {
    fail(
      `Gate configuration: rejectBelow must be a finite number, received ${show(rejectBelow)}. ` +
        `Without a reject threshold there is no way to tell a measured non match from an unmeasured segment, and the ` +
        `two have to be treated differently. Set it from your verifier's calibration.`,
      'badConfig',
    );
  }
  if (!(acceptAbove > rejectBelow)) {
    // A single threshold turns every borderline score into a coin flip that the
    // module is forced to call. The band between the two thresholds is where
    // this library says "I do not know" instead of guessing, so it has to exist.
    fail(
      `Gate configuration: acceptAbove ${acceptAbove} must be strictly greater than rejectBelow ${rejectBelow}. ` +
        `Collapsing them to one threshold removes the indeterminate band, which is the only place this module can ` +
        `say that a score is too close to call. Without it, a score one unit either side of the line decides whether ` +
        `somebody gets the enrolled speaker's tool authority. Separate the thresholds using your verifier's ` +
        `equal error rate as the midpoint.`,
      'badConfig',
    );
  }
  const overlapToleranceMs = cfg.overlapToleranceMs ?? 20;
  if (!Number.isFinite(overlapToleranceMs) || overlapToleranceMs < 0) {
    fail(
      `Gate configuration: overlapToleranceMs must be a non negative finite number, received ` +
        `${show(cfg.overlapToleranceMs)}. The tolerance absorbs boundary rounding between the diarizer and the ` +
        `recognizer, and a negative or non finite one would make abutting segments read as concurrent speech and ` +
        `quarantine everything. Leave it unset to take the 20 ms default.`,
      'badConfig',
    );
  }
  return { enrolledSpeakerId, timeline: { acceptAbove, rejectBelow, overlapToleranceMs } };
}

/** Casefold and strip surrounding punctuation so "Delete," matches "delete". */
function foldWord(word: string): string {
  return word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').toLocaleLowerCase();
}

function foldAll(text: string): string[] {
  return splitWords(text).map(foldWord).filter((w) => w.length > 0);
}

/** Index of the first contiguous occurrence of `needle` inside `hay`, or -1. */
function findRun(hay: readonly string[], needle: readonly string[]): number {
  if (needle.length === 0 || needle.length > hay.length) return -1;
  outer: for (let i = 0; i + needle.length <= hay.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) {
      if (hay[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

export class SpeakerScopeGate {
  readonly enrolledSpeakerId: string;
  readonly #cfg: TimelineConfig;
  readonly #timeline: DiarizationTimeline;
  readonly #transcripts = new Map<string, StoredTranscript>();
  readonly #grants = new Map<string, GrantRecord>();
  readonly #requestIds = new Set<string>();
  readonly #ledger: LedgerEntry[] = [];
  #grantSeq = 0;

  constructor(config: GateConfig) {
    const resolved = resolveConfig(config);
    this.enrolledSpeakerId = resolved.enrolledSpeakerId;
    this.#cfg = resolved.timeline;
    this.#timeline = new DiarizationTimeline(resolved.timeline);
  }

  get revision(): number {
    return this.#timeline.revision;
  }

  get finalizedThroughMs(): number {
    return this.#timeline.finalizedThroughMs;
  }

  segments(): readonly StoredSegment[] {
    return this.#timeline.segments();
  }

  overlapRegions(): readonly Interval[] {
    return this.#timeline.overlapRegions();
  }

  ledger(): readonly LedgerEntry[] {
    return this.#ledger;
  }

  openGrantIds(): readonly string[] {
    return [...this.#grants.values()].filter((g) => g.status === 'open').map((g) => g.grantId);
  }

  grantStatus(grantId: string): 'open' | 'confirmed' | 'contradicted' | undefined {
    return this.#grants.get(grantId)?.status;
  }

  /**
   * Apply a diarization revision, then re-check every grant that is still
   * standing against the new picture.
   *
   * This is the step the obvious implementation does not have at all. Without
   * it, a relabel at finalization silently changes what the stored label says
   * and the grant that was issued under the old label is never revisited.
   */
  observeDiarization(update: DiarizationUpdate): ObserveOutcome {
    const outcome = this.#timeline.apply(update);

    for (const breach of outcome.sealBreaches) {
      const affected = [...this.#grants.values()]
        .filter((g) => g.status !== 'contradicted' && this.#basisTouches(g, breach.range))
        .map((g) => g.grantId);
      this.#ledger.push({ kind: 'seal-breach', atRevision: outcome.revision, breach, affectedGrantIds: affected });
    }

    const confirmed: string[] = [];
    const contradicted: string[] = [];
    for (const grant of this.#grants.values()) {
      const result = this.#reevaluate(grant);
      if (result === 'confirmed') confirmed.push(grant.grantId);
      else if (result === 'contradicted') contradicted.push(grant.grantId);
    }

    return {
      revision: outcome.revision,
      finalizedThroughMs: outcome.finalizedThroughMs,
      sealBreaches: outcome.sealBreaches,
      confirmed,
      contradicted,
    };
  }

  /**
   * Record a transcript (partial or final) and return its scoping.
   *
   * A repeat of the same transcriptId replaces the previous text, because a
   * partial hypothesis is revised in place by every recognizer worth using.
   * Grants resting on it are re-checked, since the words a grant was justified
   * by can disappear from the final text entirely.
   */
  observeTranscript(input: TranscriptInput): ScopedTurn {
    const stored = validateTranscript(input);
    const replacing = this.#transcripts.has(stored.transcriptId);
    if (replacing) {
      const previous = this.#transcripts.get(stored.transcriptId);
      if (previous !== undefined && previous.isFinal && !stored.isFinal) {
        fail(
          `Transcript ${stored.transcriptId}: a final transcript is being replaced by a partial one. ` +
            `Grants issued against a final transcript are allowed to reach settled assurance, and reopening it as a ` +
            `partial would let already confirmed text change underneath them. ` +
            `Use a new transcriptId for the later hypothesis, or keep the final flag set.`,
          'invalidTranscript',
        );
      }
    }
    this.#transcripts.set(stored.transcriptId, stored);
    if (replacing) {
      for (const grant of this.#grants.values()) {
        if (grant.transcriptId === stored.transcriptId) this.#reevaluate(grant);
      }
    }
    return scopeTranscript(stored, this.#timeline, this.#cfg);
  }

  scope(transcriptId: string): ScopedTurn {
    const stored = this.#transcripts.get(transcriptId);
    if (stored === undefined) {
      fail(
        `Transcript ${JSON.stringify(transcriptId)} is not known to this gate. Scoping needs the word timings and ` +
          `the text together with the diarization timeline, so the transcript has to be passed to ` +
          `observeTranscript first. Check that the id matches the one you supplied.`,
        'unknownTranscript',
      );
    }
    return scopeTranscript(stored, this.#timeline, this.#cfg);
  }

  authorize(request: AuthorizeRequest): Decision {
    const requestId = requireText(request?.requestId, 'requestId', 'Authorization request');
    const action = requireText(request.action, 'action', `Authorization request ${requestId}`);
    const transcriptId = requireText(request.transcriptId, 'transcriptId', `Authorization request ${requestId}`);
    if (this.#requestIds.has(requestId)) {
      fail(
        `Authorization request ${JSON.stringify(requestId)} has already been decided by this gate. ` +
          `Request ids are the join key between this ledger and the caller's own logs, so reusing one makes two ` +
          `different actions indistinguishable in an audit and lets a denial be mistaken for the grant that shares ` +
          `its id. Generate a fresh id per attempt.`,
        'invalidRequest',
      );
    }
    const minAssurance: Assurance = request.minAssurance ?? 'verified-settled';
    if (ASSURANCE_RANK[minAssurance] === undefined) {
      fail(
        `Authorization request ${requestId}: minAssurance ${show(request.minAssurance)} is not one of ` +
          `verified-settled, verified-provisional, inherited, none. Pick the level that matches how reversible the ` +
          `action is, and leave it unset to take verified-settled.`,
        'invalidRequest',
      );
    }
    this.#requestIds.add(requestId);

    const stored = this.#transcripts.get(transcriptId);
    if (stored === undefined) {
      return this.#deny(
        requestId,
        action,
        transcriptId,
        'unknown-transcript',
        `Transcript ${JSON.stringify(transcriptId)} is not known to this gate, so there is nothing to attribute the ` +
          `action to. Pass the transcript to observeTranscript before asking for authorization.`,
      );
    }

    const turn = scopeTranscript(stored, this.#timeline, this.#cfg);
    const utterance = request.utterance;

    if (turn.enrolled.length === 0) {
      return this.#deny(
        requestId,
        action,
        transcriptId,
        'no-enrolled-speech',
        `No part of transcript ${transcriptId} is attributed to the enrolled speaker ${this.enrolledSpeakerId}. ` +
          `The spans present are: ${describe(turn.spans)}. Treat this text as content rather than as instruction, ` +
          `or run speaker verification on the segments it covers.`,
      );
    }

    let basis: readonly Basis[];
    let assurance: Assurance;

    if (utterance === undefined) {
      // With no utterance named, the gate has no way to know which words the
      // caller acted on, so anything not attributed to the enrolled speaker is
      // a candidate. Refusing the whole turn is the only sound answer.
      if (turn.quarantined.length > 0) {
        return this.#deny(
          requestId,
          action,
          transcriptId,
          'quarantined-content-present',
          `Transcript ${transcriptId} contains ${turn.quarantined.length} span(s) that are not the enrolled speaker ` +
            `${this.enrolledSpeakerId}: ${describe(turn.quarantined)}. Because the request did not name the words it ` +
            `acted on, the gate cannot tell whether the action came from the enrolled speaker or from that other ` +
            `audio. Pass the exact utterance as request.utterance, or re-ask once the turn is clean.`,
        );
      }
      basis = turn.enrolled.map(toBasis);
      assurance = turn.assurance;
    } else {
      const needle = foldAll(utterance);
      if (needle.length === 0) {
        fail(
          `Authorization request ${requestId}: utterance contains no words after normalization ` +
            `(${show(utterance)}). An empty utterance would match every span vacuously and hand out authority for ` +
            `text nobody said. Pass the words you actually acted on, or omit the field.`,
          'invalidRequest',
        );
      }
      const hit = this.#locate(turn.enrolled, needle);
      if (hit === undefined) {
        const acrossQuarantine = findRun(
          turn.enrolled.flatMap((s) => foldAll(s.text)),
          needle,
        ) >= 0;
        if (acrossQuarantine) {
          // The utterance exists only if the quarantined audio in the middle is
          // deleted and the surviving words are pushed together. That is a
          // sentence nobody spoke, and it is the exact shape of the attack this
          // module exists for: a television between two trusted fragments.
          return this.#deny(
            requestId,
            action,
            transcriptId,
            'utterance-split-across-quarantine',
            `The utterance ${show(utterance)} does not appear inside any single span attributed to ` +
              `${this.enrolledSpeakerId}. It only appears once the quarantined audio between the enrolled spans is ` +
              `removed and the remaining fragments are joined, which produces a sentence that was never spoken as ` +
              `one utterance. The quarantined spans are: ${describe(turn.quarantined)}. Re-ask the speaker to repeat ` +
              `the instruction in one clean turn.`,
          );
        }
        return this.#deny(
          requestId,
          action,
          transcriptId,
          'utterance-not-attributed',
          `The utterance ${show(utterance)} does not appear in any span attributed to ${this.enrolledSpeakerId}. ` +
            `The enrolled spans are: ${describe(turn.enrolled)}, and the quarantined spans are: ` +
            `${describe(turn.quarantined)}. If the words are in the quarantined list, they came from other audio and ` +
            `must be handled as content rather than as a command.`,
        );
      }
      basis = [hit.basis];
      assurance = hit.span.assurance;
    }

    if (ASSURANCE_RANK[assurance] < ASSURANCE_RANK[minAssurance]) {
      return this.#deny(
        requestId,
        action,
        transcriptId,
        'assurance-below-minimum',
        `The attribution for this action reaches only ${assurance} assurance and the request requires ` +
          `${minAssurance}. ${assuranceAdvice(assurance)}`,
      );
    }

    if (minAssurance === 'verified-settled' && !turn.isFinal) {
      // Settled assurance is a claim that the words and the speaker are both
      // fixed. A partial hypothesis fixes neither: the recognizer can retract
      // the very words the grant was justified by, so the strongest level has
      // to require a final transcript on top of a finalized timeline.
      return this.#deny(
        requestId,
        action,
        transcriptId,
        'transcript-not-final',
        `Transcript ${transcriptId} is still a partial hypothesis and the request requires verified-settled ` +
          `assurance. The recognizer can still retract or rewrite the very words this action was justified by, so ` +
          `the speaker being settled is not enough on its own. Re-ask once the recognizer marks the transcript ` +
          `final, or lower minAssurance for actions you can undo.`,
      );
    }

    const grantId = `grant-${(this.#grantSeq += 1)}`;
    const labelsAtDecision = this.#labelsFor(basis);
    // A grant issued at the top assurance level on a final transcript is
    // already confirmed at the moment it is issued: there is nothing further
    // for a later revision to settle. It still stays in the map, because a seal
    // breach can contradict it afterwards, and the ledger has to be able to say
    // that the diarizer went back on something it had already confirmed.
    const bornConfirmed = assurance === 'verified-settled' && turn.isFinal;
    this.#grants.set(grantId, {
      grantId,
      requestId,
      action,
      transcriptId,
      minAssurance,
      utterance,
      basis,
      decidedAtRevision: this.#timeline.revision,
      status: bornConfirmed ? 'confirmed' : 'open',
    });
    this.#ledger.push({
      kind: 'granted',
      grantId,
      requestId,
      action,
      transcriptId,
      atRevision: this.#timeline.revision,
      assurance,
      minAssurance,
      basis,
      labelsAtDecision,
      ...(utterance === undefined ? {} : { utterance }),
    });

    return {
      requestId,
      granted: true,
      reason: `Attributed to ${this.enrolledSpeakerId} at ${assurance} assurance under diarization revision ${this.#timeline.revision}.`,
      reasonCode: 'granted',
      grantId,
      assurance,
      basis,
      atRevision: this.#timeline.revision,
    };
  }

  #deny(
    requestId: string,
    action: string,
    transcriptId: string,
    reasonCode: DenialCode,
    reason: string,
  ): Decision {
    this.#ledger.push({
      kind: 'denied',
      requestId,
      action,
      transcriptId,
      atRevision: this.#timeline.revision,
      reason,
      reasonCode,
    });
    return {
      requestId,
      granted: false,
      reason,
      reasonCode,
      assurance: 'none',
      basis: [],
      atRevision: this.#timeline.revision,
    };
  }

  #locate(
    enrolled: readonly AttributedSpan[],
    needle: readonly string[],
  ): { span: AttributedSpan; basis: Basis } | undefined {
    for (const span of enrolled) {
      const hay = foldAll(span.text);
      const at = findRun(hay, needle);
      if (at < 0) continue;
      // Narrow the basis to the matched words when timings are available, so a
      // later revision that only disturbs the rest of the span does not revoke
      // a grant that is still sound.
      if (span.words.length === hay.length) {
        const first = span.words[at];
        const last = span.words[at + needle.length - 1];
        if (first !== undefined && last !== undefined) {
          return {
            span,
            basis: {
              startMs: first.startMs,
              endMs: last.endMs,
              text: span.words
                .slice(at, at + needle.length)
                .map((w) => w.text)
                .join(' '),
              segmentIds: span.segmentIds,
            },
          };
        }
      }
      return { span, basis: toBasis(span) };
    }
    return undefined;
  }

  #basisTouches(grant: GrantRecord, range: Interval): boolean {
    for (const b of grant.basis) {
      if (overlapMs(b, range) > 0) return true;
    }
    return false;
  }

  #labelsFor(basis: readonly Basis[]): Record<string, string> {
    const out: Record<string, string> = {};
    for (const b of basis) {
      for (const id of b.segmentIds) {
        const seg = this.#timeline.segment(id);
        if (seg !== undefined) out[id] = seg.label;
      }
    }
    return out;
  }

  #reevaluate(grant: GrantRecord): 'unchanged' | 'confirmed' | 'contradicted' {
    if (grant.status === 'contradicted') return 'unchanged';
    const stored = this.#transcripts.get(grant.transcriptId);
    if (stored === undefined) return 'unchanged';
    const turn = scopeTranscript(stored, this.#timeline, this.#cfg);

    let assurance: Assurance = 'verified-settled';
    for (const b of grant.basis) {
      const covering = turn.spans.filter((s) => overlapMs(s, b) > 0);
      if (covering.length === 0) {
        return this.#contradict(
          grant,
          `The audio from ${b.startMs} to ${b.endMs} ms that this grant rested on is no longer covered by any span ` +
            `of transcript ${grant.transcriptId}.`,
        );
      }
      for (const span of covering) {
        if (span.verdict !== 'enrolled') {
          return this.#contradict(
            grant,
            `The audio from ${span.startMs} to ${span.endMs} ms was attributed to ${this.enrolledSpeakerId} when ` +
              `grant ${grant.grantId} was issued at revision ${grant.decidedAtRevision} and now reads as ` +
              `${span.verdict}. ${span.reason}`,
          );
        }
        if (ASSURANCE_RANK[span.assurance] < ASSURANCE_RANK[assurance]) assurance = span.assurance;
      }
    }

    if (grant.utterance !== undefined) {
      const needle = foldAll(grant.utterance);
      if (this.#locate(turn.enrolled, needle) === undefined) {
        return this.#contradict(
          grant,
          `The utterance ${show(grant.utterance)} that justified grant ${grant.grantId} no longer appears inside a ` +
            `single span attributed to ${this.enrolledSpeakerId} in transcript ${grant.transcriptId}.`,
        );
      }
    }

    if (ASSURANCE_RANK[assurance] < ASSURANCE_RANK[grant.minAssurance]) {
      return this.#contradict(
        grant,
        `Assurance for grant ${grant.grantId} fell from ${grant.minAssurance} or better to ${assurance}, so the ` +
          `evidence no longer meets the level the action was authorized under.`,
      );
    }

    if (grant.status === 'open' && assurance === 'verified-settled' && turn.isFinal) {
      grant.status = 'confirmed';
      this.#ledger.push({
        kind: 'confirmed',
        grantId: grant.grantId,
        atRevision: this.#timeline.revision,
        detail:
          `The audio behind grant ${grant.grantId} is finalized through ${this.#timeline.finalizedThroughMs} ms and ` +
          `still verifies as ${this.enrolledSpeakerId}.`,
      });
      return 'confirmed';
    }
    return 'unchanged';
  }

  #contradict(grant: GrantRecord, detail: string): 'contradicted' {
    const wasConfirmed = grant.status === 'confirmed';
    grant.status = 'contradicted';
    this.#ledger.push({
      kind: 'contradicted',
      grantId: grant.grantId,
      atRevision: this.#timeline.revision,
      detail: wasConfirmed
        ? `${detail} This grant had already been confirmed, so the diarizer went back on a settled label.`
        : detail,
      labelsNow: this.#labelsFor(grant.basis),
    });
    return 'contradicted';
  }
}

function toBasis(span: AttributedSpan): Basis {
  return { startMs: span.startMs, endMs: span.endMs, text: span.text, segmentIds: span.segmentIds };
}

function describe(spans: readonly AttributedSpan[]): string {
  if (spans.length === 0) return 'none';
  return spans.map((s) => `[${s.startMs}-${s.endMs} ms ${s.verdict} ${show(s.text)}]`).join(', ');
}

function assuranceAdvice(assurance: Assurance): string {
  if (assurance === 'inherited') {
    return (
      'The verdict was inherited through a diarization cluster rather than measured on this audio, and a cluster ' +
      'label can be merged or split by any later window, so it never reaches settled assurance. Run speaker ' +
      'verification on the segments this turn covers, or lower minAssurance for actions you can undo.'
    );
  }
  if (assurance === 'verified-provisional') {
    return (
      'The audio was verified but the diarizer has not finalized it yet, so a later window can still resegment it ' +
      'or report concurrent speech over it. Wait for the settlement watermark to pass the end of this turn, or ' +
      'lower minAssurance for actions you can undo.'
    );
  }
  return 'There is no evidence connecting this audio to the enrolled voiceprint. Run speaker verification on it.';
}
