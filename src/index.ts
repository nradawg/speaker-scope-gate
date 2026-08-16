/**
 * speaker-scope-gate: scope turns and tool authority to the enrolled speaker so
 * overheard speech stays data.
 *
 * The obvious implementation attaches the diarization label of the segment that
 * produced a transcript, and authorizes an action when that label equals the
 * enrolled speaker's. It fails in two ways that matter.
 *
 * LABELS MOVE. Diarization labels are assigned per window and reassigned when a
 * later window merges or splits clusters. A segment that was speaker 1 during
 * partials becomes speaker 2 at finalization, long after a tool ran under the
 * enrolled speaker's authority. Because the naive store overwrites the label in
 * place, the audit trail then shows an action attributed to somebody who never
 * spoke it, with no record that the attribution ever changed. This module never
 * grants authority on a label. Authority comes from a speaker verification
 * score measured on that audio, the label only carries a verdict to segments
 * that were not measured, an inherited verdict can never reach the assurance
 * level that side effecting actions require, and every grant is re-checked
 * against every later revision and either confirmed or contradicted in an
 * append only ledger.
 *
 * WINDOWS ARE NOT SPEAKERS. A recognizer window carries a single label while
 * two people talked, so a background voice or a television uttering something
 * that reads like an instruction is folded into the trusted speaker's turn.
 * This module treats concurrent speech as a first class verdict, derives it
 * from the diarizer's own overlapping segments as well as from an explicit
 * detector, cuts the transcript at word granularity, and refuses to cut it at
 * all when the word timings are missing or do not reconstruct the text. An
 * action must name the words it acted on, and those words have to sit inside
 * one contiguous span attributed to the enrolled speaker: an instruction that
 * only exists once the quarantined audio between two trusted fragments is
 * deleted is a sentence nobody spoke, and it is refused.
 *
 * This is defensive. Nothing here identifies a speaker on its own: it consumes
 * a diarizer and a verifier and refuses to let their uncertainty be rounded off.
 */

export { SpeakerScopeError, type SpeakerScopeErrorCode } from './errors.js';

export {
  DiarizationTimeline,
  classify,
  normalizeIntervals,
  overlapMs,
  subtractIntervals,
  type DiarizationUpdate,
  type EvidenceClass,
  type Interval,
  type SealBreach,
  type SealBreachKind,
  type SegmentInput,
  type StoredSegment,
  type TimelineConfig,
  type UpdateOutcome,
} from './timeline.js';

export {
  ASSURANCE_RANK,
  normalizeWhitespace,
  scopeTranscript,
  segmentVerdict,
  validateTranscript,
  type Assurance,
  type AttributedSpan,
  type ScopedTurn,
  type SegmentVerdict,
  type StoredTranscript,
  type TranscriptInput,
  type Verdict,
  type WordInput,
} from './attribution.js';

export {
  SpeakerScopeGate,
  type AuthorizeRequest,
  type Basis,
  type Decision,
  type DenialCode,
  type GateConfig,
  type LedgerEntry,
  type ObserveOutcome,
} from './gate.js';
