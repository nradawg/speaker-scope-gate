/**
 * Every refusal in this module is a refusal to guess. The failure mode this
 * library exists to prevent is silent: a tool runs under the enrolled
 * speaker's authority because some intermediate step filled in a value it did
 * not actually know. So the errors are loud, they name the field, and they say
 * what the caller has to supply instead.
 */

export type SpeakerScopeErrorCode =
  | 'badConfig'
  | 'invalidSegment'
  | 'invalidUpdate'
  | 'invalidTranscript'
  | 'invalidRequest'
  | 'staleRevision'
  | 'watermarkRegression'
  | 'unknownSegment'
  | 'unknownLabel'
  | 'unknownTranscript';

export class SpeakerScopeError extends Error {
  readonly code: SpeakerScopeErrorCode;

  constructor(message: string, code: SpeakerScopeErrorCode) {
    super(message);
    this.name = 'SpeakerScopeError';
    this.code = code;
  }
}

export function fail(message: string, code: SpeakerScopeErrorCode): never {
  throw new SpeakerScopeError(message, code);
}

/** Renders a value for an error message without letting a huge blob in. */
export function show(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value.length > 60 ? `${value.slice(0, 57)}...` : value);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return String(value);
  if (value === undefined) return 'undefined';
  return Object.prototype.toString.call(value);
}

/**
 * Timestamps have to be finite numbers because every downstream comparison
 * (settled or not, overlapping or not, inside a span or not) is an inequality,
 * and NaN makes every inequality false. A NaN timestamp would therefore read as
 * "no overlap anywhere, covered by nothing" and quietly widen the trusted span
 * instead of narrowing it.
 */
export function requireMs(value: unknown, field: string, context: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(
      `${context}: ${field} must be a finite number of milliseconds, received ${show(value)}. ` +
        `Timestamps drive every overlap and settlement comparison in this module, and a non finite value makes ` +
        `those comparisons silently false, which widens the trusted span rather than narrowing it. ` +
        `Supply a real timestamp from the recognizer, or drop the item entirely if you do not have one.`,
      'invalidSegment',
    );
  }
  if (value < 0) {
    fail(
      `${context}: ${field} must not be negative, received ${value}. ` +
        `Timestamps are measured from the start of the audio stream, so a negative value means the caller is ` +
        `mixing two different clocks. Rebase the timings onto the stream clock before passing them in.`,
      'invalidSegment',
    );
  }
  return value;
}

export function requireText(value: unknown, field: string, context: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    fail(
      `${context}: ${field} must be a non empty string, received ${show(value)}. ` +
        `This value is used as an identity key in the audit ledger, and an empty key would let two unrelated ` +
        `records collide and appear to confirm each other. Supply the identifier your recognizer assigned.`,
      'invalidSegment',
    );
  }
  return value;
}

export function requireScore(value: unknown, context: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(
      `${context}: score must be a finite number when it is present, received ${show(value)}. ` +
        `A non finite score compares false against both the accept threshold and the reject threshold, so the ` +
        `segment would land in the indeterminate band by accident rather than by measurement. ` +
        `Omit the field entirely if verification did not run on this segment.`,
      'invalidSegment',
    );
  }
  return value;
}
