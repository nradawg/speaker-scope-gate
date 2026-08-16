/**
 * The diarization timeline: the mutable, revisable picture of who spoke when.
 *
 * The single most important property modelled here is that a diarization label
 * is NOT an identity. It is a cluster index, assigned per window, valid only
 * relative to the other clusters in the same window. When a later window merges
 * two clusters or splits one, every label in the affected range is rewritten.
 * A store that overwrites labels in place therefore destroys the only evidence
 * that an earlier decision was made under a different picture of the world.
 *
 * So this timeline does three things the obvious one does not:
 *
 *   1. It keeps a settlement watermark. The diarizer promises that labels for
 *      audio ending at or before `finalizedThroughMs` will not move again.
 *      Anything past the watermark is provisional by construction.
 *
 *   2. It diffs each update against the previous committed state and reports a
 *      SEAL BREACH whenever something that was already settled changes anyway.
 *      Breaches are returned as data rather than thrown, because a diarizer
 *      going back on its promise is a fact about the outside world, and the
 *      correct response is to withdraw the grants that rested on it, not to
 *      crash the audio pipeline.
 *
 *   3. It refuses updates that are structurally incoherent (a revision that
 *      goes backwards, a watermark that un finalizes audio, a merge map with a
 *      chain in it), because those are caller bugs and applying them would make
 *      the settlement promise meaningless for every later decision.
 */

import { fail, requireMs, requireScore, requireText } from './errors.js';

export interface Interval {
  readonly startMs: number;
  readonly endMs: number;
}

export interface SegmentInput {
  /**
   * Stable identity for this stretch of audio, assigned by the recognizer.
   * This is deliberately separate from `label`: the whole point of the module
   * is that the label can be reassigned while the audio cannot.
   */
  segmentId: string;
  startMs: number;
  endMs: number;
  /** The diarizer's cluster label for this segment as of this revision. */
  label: string;
  /**
   * Speaker verification score for the enrolled voiceprint over this segment's
   * audio. Optional, because verification is usually run on a subset of
   * segments and the rest inherit through the cluster. Inherited attribution is
   * never treated as strongly as a measured one.
   */
  score?: number;
}

export interface DiarizationUpdate {
  /** Strictly increasing. Identifies the picture of the world this update sets. */
  revision: number;
  /** Labels for audio ending at or before this timestamp are promised stable. */
  finalizedThroughMs: number;
  /** New segments, or replacements for segments already known by id. */
  segments?: SegmentInput[];
  /** Per segment label override. This is how a cluster split is expressed. */
  relabel?: Record<string, string>;
  /** Old label to new label. This is how a cluster merge is expressed. */
  mergeLabels?: Record<string, string>;
  /** Regions where an overlapped speech detector found concurrent speakers. */
  overlaps?: Interval[];
}

export interface StoredSegment {
  readonly segmentId: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly label: string;
  readonly score?: number;
  readonly firstSeenRevision: number;
  readonly labelRevision: number;
}

export type SealBreachKind = 'label' | 'boundary' | 'evidence' | 'overlap' | 'removal';

export interface SealBreach {
  readonly kind: SealBreachKind;
  readonly revision: number;
  readonly segmentId?: string;
  readonly range: Interval;
  readonly detail: string;
}

export interface UpdateOutcome {
  readonly revision: number;
  readonly finalizedThroughMs: number;
  readonly sealBreaches: readonly SealBreach[];
}

export interface TimelineConfig {
  readonly acceptAbove: number;
  readonly rejectBelow: number;
  readonly overlapToleranceMs: number;
}

/** Which side of the two thresholds a score falls on, or absence of a score. */
export type EvidenceClass = 'accept' | 'reject' | 'band' | 'none';

export function classify(score: number | undefined, cfg: TimelineConfig): EvidenceClass {
  if (score === undefined) return 'none';
  if (score >= cfg.acceptAbove) return 'accept';
  if (score <= cfg.rejectBelow) return 'reject';
  return 'band';
}

export function overlapMs(a: Interval, b: Interval): number {
  return Math.min(a.endMs, b.endMs) - Math.max(a.startMs, b.startMs);
}

export function normalizeIntervals(list: readonly Interval[]): Interval[] {
  const sorted = [...list].filter((i) => i.endMs > i.startMs).sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const out: Interval[] = [];
  for (const next of sorted) {
    const last = out[out.length - 1];
    if (last !== undefined && next.startMs <= last.endMs) {
      if (next.endMs > last.endMs) out[out.length - 1] = { startMs: last.startMs, endMs: next.endMs };
    } else {
      out.push({ startMs: next.startMs, endMs: next.endMs });
    }
  }
  return out;
}

/** The parts of `probe` not covered by any interval in `cover`. */
export function subtractIntervals(probe: Interval, cover: readonly Interval[]): Interval[] {
  const out: Interval[] = [];
  let cursor = probe.startMs;
  for (const c of normalizeIntervals(cover)) {
    if (c.endMs <= cursor) continue;
    if (c.startMs >= probe.endMs) break;
    if (c.startMs > cursor) out.push({ startMs: cursor, endMs: Math.min(c.startMs, probe.endMs) });
    cursor = Math.max(cursor, c.endMs);
    if (cursor >= probe.endMs) break;
  }
  if (cursor < probe.endMs) out.push({ startMs: cursor, endMs: probe.endMs });
  return out.filter((i) => i.endMs > i.startMs);
}

function validateSegment(raw: SegmentInput, revision: number): SegmentInput {
  const where = `diarization update at revision ${revision}`;
  const segmentId = requireText(raw?.segmentId, 'segmentId', where);
  const label = requireText(raw?.label, 'label', `${where}, segment ${segmentId}`);
  const startMs = requireMs(raw?.startMs, 'startMs', `${where}, segment ${segmentId}`);
  const endMs = requireMs(raw?.endMs, 'endMs', `${where}, segment ${segmentId}`);
  if (endMs <= startMs) {
    fail(
      `${where}: segment ${segmentId} has endMs ${endMs} at or before startMs ${startMs}. ` +
        `A zero width or inverted segment covers no audio, so no transcript word can ever be attributed to it, ` +
        `yet it still joins a cluster and can flip that cluster from coherent to incoherent. ` +
        `Drop the segment or correct its boundaries before passing the update in.`,
      'invalidSegment',
    );
  }
  const score = raw.score === undefined ? undefined : requireScore(raw.score, `${where}, segment ${segmentId}`);
  return score === undefined ? { segmentId, label, startMs, endMs } : { segmentId, label, startMs, endMs, score };
}

export class DiarizationTimeline {
  #revision = -1;
  #finalizedThroughMs = 0;
  #segments = new Map<string, StoredSegment>();
  #explicitOverlaps: Interval[] = [];
  #overlapCache: Interval[] | null = null;

  constructor(private readonly cfg: TimelineConfig) {}

  get revision(): number {
    return this.#revision;
  }

  get finalizedThroughMs(): number {
    return this.#finalizedThroughMs;
  }

  segments(): readonly StoredSegment[] {
    return [...this.#segments.values()].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  }

  segment(segmentId: string): StoredSegment | undefined {
    return this.#segments.get(segmentId);
  }

  isSettled(segment: StoredSegment): boolean {
    return segment.endMs <= this.#finalizedThroughMs;
  }

  /** Segments currently carrying a given label. Rebuilt from the store so a remap cannot leave a stale index. */
  cluster(label: string): StoredSegment[] {
    return this.segments().filter((s) => s.label === label);
  }

  apply(update: DiarizationUpdate): UpdateOutcome {
    if (typeof update?.revision !== 'number' || !Number.isInteger(update.revision) || update.revision < 0) {
      fail(
        `Diarization update: revision must be a non negative integer, received ${String(update?.revision)}. ` +
          `The revision number is what every grant in the ledger is stamped with, so a missing or fractional one ` +
          `makes it impossible to say which picture of the speakers a past decision was made under. ` +
          `Number the updates from your diarizer sequentially and pass that number through.`,
        'invalidUpdate',
      );
    }
    if (update.revision <= this.#revision) {
      fail(
        `Diarization update: revision ${update.revision} does not advance past the current revision ${this.#revision}. ` +
          `Applying an out of order update would let an older picture of the speakers overwrite a newer one, which is ` +
          `exactly how a segment that was already reassigned gets quietly reassigned back. ` +
          `Drop the late update, or renumber it if your transport really did deliver it out of order.`,
        'staleRevision',
      );
    }
    const finalizedThroughMs = requireMs(update.finalizedThroughMs, 'finalizedThroughMs', 'Diarization update');
    if (finalizedThroughMs < this.#finalizedThroughMs) {
      fail(
        `Diarization update: finalizedThroughMs ${finalizedThroughMs} is earlier than the previously promised ` +
          `${this.#finalizedThroughMs}. The watermark is a promise that labels before it will not move, and every ` +
          `settled grant already issued rests on that promise. Un finalizing audio retroactively would make the ` +
          `promise meaningless rather than merely broken. If your diarizer really can rewind, restart the gate for a ` +
          `new session instead of moving the watermark backwards.`,
        'watermarkRegression',
      );
    }

    const prevFinalized = this.#finalizedThroughMs;
    // Staged, so a validation failure late in the update cannot leave the
    // timeline half applied. A half applied timeline is worse than a rejected
    // one, because the caller has no way to tell which half landed.
    const staged = new Map(this.#segments);

    for (const raw of update.segments ?? []) {
      const seg = validateSegment(raw, update.revision);
      const prev = staged.get(seg.segmentId);
      const labelChanged = prev === undefined || prev.label !== seg.label;
      // A re declaration that omits `score` keeps the score already on record.
      // Verification evidence is expensive to produce and there is no way to
      // express "I withdraw the measurement" that is distinguishable from "I
      // did not repeat it", so the conservative reading is to keep it.
      const score = seg.score !== undefined ? seg.score : prev?.score;
      staged.set(seg.segmentId, {
        segmentId: seg.segmentId,
        startMs: seg.startMs,
        endMs: seg.endMs,
        label: seg.label,
        ...(score === undefined ? {} : { score }),
        firstSeenRevision: prev?.firstSeenRevision ?? update.revision,
        labelRevision: labelChanged ? update.revision : (prev?.labelRevision ?? update.revision),
      });
    }

    this.#applyMerges(update, staged);
    this.#applyRelabels(update, staged);
    this.#rejectSelfOverlap(staged, update.revision);

    const stagedOverlaps = this.#stageOverlaps(update);
    const breaches = this.#diffSeal(staged, stagedOverlaps, prevFinalized, update.revision);

    this.#revision = update.revision;
    this.#finalizedThroughMs = finalizedThroughMs;
    this.#segments = staged;
    this.#explicitOverlaps = stagedOverlaps;
    this.#overlapCache = null;

    return { revision: this.#revision, finalizedThroughMs: this.#finalizedThroughMs, sealBreaches: breaches };
  }

  #applyMerges(update: DiarizationUpdate, staged: Map<string, StoredSegment>): void {
    const merge = update.mergeLabels ?? {};
    const effective = Object.entries(merge).filter(([from, to]) => from !== to);
    const present = new Set([...staged.values()].map((s) => s.label));
    const sources = new Set(effective.map(([from]) => from));

    for (const [from, to] of effective) {
      requireText(from, 'mergeLabels key', `Diarization update at revision ${update.revision}`);
      requireText(to, `mergeLabels value for ${from}`, `Diarization update at revision ${update.revision}`);
      if (!present.has(from)) {
        fail(
          `Diarization update at revision ${update.revision}: mergeLabels names source label ${JSON.stringify(from)}, ` +
            `which no segment currently carries. A merge that names a label the timeline has never seen means the ` +
            `caller and the diarizer disagree about the current clustering, and applying the rest of the map would ` +
            `commit half of a disagreement. Send the segments that carry that label in the same update, or drop the entry.`,
          'unknownLabel',
        );
      }
      // A chained map (A to B and B to C) has no defined result: applying the
      // entries in one order lands everything on C, the other order splits them
      // between B and C. Refusing is the only answer that cannot be wrong.
      if (sources.has(to)) {
        fail(
          `Diarization update at revision ${update.revision}: mergeLabels maps ${JSON.stringify(from)} to ` +
            `${JSON.stringify(to)}, but ${JSON.stringify(to)} is itself remapped in the same update. The result of a ` +
            `chained merge depends on which entry is applied first, so there is no single correct outcome. ` +
            `Flatten the chain yourself so every source maps directly to its final label, or send the merges as two ` +
            `successive revisions.`,
          'invalidUpdate',
        );
      }
    }

    if (effective.length === 0) return;
    const map = new Map(effective);
    for (const [id, seg] of staged) {
      const to = map.get(seg.label);
      if (to !== undefined) staged.set(id, { ...seg, label: to, labelRevision: update.revision });
    }
  }

  #applyRelabels(update: DiarizationUpdate, staged: Map<string, StoredSegment>): void {
    // Splits run after merges on purpose. A merge is a statement about a whole
    // cluster and a split is a statement about one segment, so when both appear
    // in the same revision the more specific statement has to win. The other
    // order would fold a just split segment straight back into the merged cluster.
    for (const [segmentId, label] of Object.entries(update.relabel ?? {})) {
      const prev = staged.get(segmentId);
      if (prev === undefined) {
        fail(
          `Diarization update at revision ${update.revision}: relabel names segment ${JSON.stringify(segmentId)}, ` +
            `which the timeline has never seen. Relabelling an unknown segment would create a cluster member with no ` +
            `audio behind it, and that phantom member can flip a cluster from coherent to incoherent and revoke ` +
            `grants for no reason. Send the segment in the same update, or remove the entry.`,
          'unknownSegment',
        );
      }
      requireText(label, `relabel value for ${segmentId}`, `Diarization update at revision ${update.revision}`);
      if (prev.label === label) continue;
      staged.set(segmentId, { ...prev, label, labelRevision: update.revision });
    }
  }

  #rejectSelfOverlap(staged: Map<string, StoredSegment>, revision: number): void {
    const ordered = [...staged.values()].sort((a, b) => a.startMs - b.startMs);
    for (let i = 0; i < ordered.length; i += 1) {
      const a = ordered[i];
      if (a === undefined) continue;
      for (let j = i + 1; j < ordered.length; j += 1) {
        const b = ordered[j];
        if (b === undefined || b.startMs >= a.endMs) break;
        if (a.label !== b.label) continue;
        if (overlapMs(a, b) <= this.cfg.overlapToleranceMs) continue;
        // Two simultaneous segments with the SAME label cannot both be true: one
        // speaker does not overlap themselves. Treating it as concurrent speech
        // would quarantine the enrolled speaker's own words, and ignoring it
        // would let a duplicated segment double count as evidence.
        fail(
          `Diarization update at revision ${revision}: segments ${a.segmentId} and ${b.segmentId} both carry label ` +
            `${JSON.stringify(a.label)} and overlap in time by ${overlapMs(a, b)} ms. One speaker cannot overlap ` +
            `themselves, so this is either a duplicated segment or a label that was applied to the wrong one. ` +
            `Reading it as concurrent speech would quarantine the enrolled speaker's own words, and ignoring it would ` +
            `let the same audio count twice as verification evidence. Fix the clustering before applying the update.`,
          'invalidUpdate',
        );
      }
    }
  }

  #stageOverlaps(update: DiarizationUpdate): Interval[] {
    const incoming: Interval[] = [];
    for (const raw of update.overlaps ?? []) {
      const startMs = requireMs(raw?.startMs, 'overlap startMs', `Diarization update at revision ${update.revision}`);
      const endMs = requireMs(raw?.endMs, 'overlap endMs', `Diarization update at revision ${update.revision}`);
      if (endMs <= startMs) {
        fail(
          `Diarization update at revision ${update.revision}: overlap region has endMs ${endMs} at or before startMs ` +
            `${startMs}. An empty overlap region quarantines nothing while still reading as if concurrent speech had ` +
            `been checked for and found. Drop the region or correct its bounds.`,
          'invalidUpdate',
        );
      }
      incoming.push({ startMs, endMs });
    }
    return normalizeIntervals([...this.#explicitOverlaps, ...incoming]);
  }

  #diffSeal(
    staged: Map<string, StoredSegment>,
    stagedOverlaps: readonly Interval[],
    prevFinalized: number,
    revision: number,
  ): SealBreach[] {
    const breaches: SealBreach[] = [];
    // Comparing the whole committed state against the whole staged state at the
    // end, rather than checking each mutation as it is applied, means a merge
    // followed by a split that lands back on the original label is correctly
    // reported as no breach at all.
    for (const [id, prev] of this.#segments) {
      if (prev.endMs > prevFinalized) continue;
      const now = staged.get(id);
      if (now === undefined) {
        breaches.push({
          kind: 'removal',
          revision,
          segmentId: id,
          range: { startMs: prev.startMs, endMs: prev.endMs },
          detail: `Segment ${id} was settled at ${prevFinalized} ms and is no longer present.`,
        });
        continue;
      }
      if (now.label !== prev.label) {
        breaches.push({
          kind: 'label',
          revision,
          segmentId: id,
          range: { startMs: prev.startMs, endMs: prev.endMs },
          detail:
            `Segment ${id} was settled at ${prevFinalized} ms with label ${JSON.stringify(prev.label)} and now ` +
            `carries ${JSON.stringify(now.label)}.`,
        });
      }
      if (now.startMs !== prev.startMs || now.endMs !== prev.endMs) {
        breaches.push({
          kind: 'boundary',
          revision,
          segmentId: id,
          range: { startMs: Math.min(prev.startMs, now.startMs), endMs: Math.max(prev.endMs, now.endMs) },
          detail:
            `Segment ${id} was settled covering ${prev.startMs} to ${prev.endMs} ms and now covers ` +
            `${now.startMs} to ${now.endMs} ms.`,
        });
      }
      if (classify(now.score, this.cfg) !== classify(prev.score, this.cfg)) {
        breaches.push({
          kind: 'evidence',
          revision,
          segmentId: id,
          range: { startMs: prev.startMs, endMs: prev.endMs },
          detail:
            `Segment ${id} was settled with verification class ${classify(prev.score, this.cfg)} and now measures ` +
            `${classify(now.score, this.cfg)}.`,
        });
      }
    }

    // A late overlap region over settled audio is the sharpest breach of the
    // lot: it says the audio a grant rests on was never single speaker, so the
    // grant was decided on a turn that had somebody else inside it.
    for (const region of stagedOverlaps) {
      if (region.startMs >= prevFinalized) continue;
      const clipped: Interval = { startMs: region.startMs, endMs: Math.min(region.endMs, prevFinalized) };
      for (const fresh of subtractIntervals(clipped, this.#explicitOverlaps)) {
        if (fresh.endMs - fresh.startMs <= this.cfg.overlapToleranceMs) continue;
        breaches.push({
          kind: 'overlap',
          revision,
          range: fresh,
          detail:
            `Concurrent speech was reported over settled audio from ${fresh.startMs} to ${fresh.endMs} ms, which was ` +
            `promised stable at ${prevFinalized} ms.`,
        });
      }
    }

    return breaches;
  }

  /**
   * Every region where more than one speaker was talking, from two sources.
   *
   * Explicit regions come from an overlapped speech detector. Derived regions
   * are the pairwise intersections of segments carrying different labels: the
   * diarizer has, in effect, already said two people were talking at once, and
   * a caller with no separate detector should still get that for free. The
   * obvious implementation only looks at the explicit list and therefore treats
   * a diarizer that emits overlapping segments as if it had emitted none.
   */
  overlapRegions(): readonly Interval[] {
    if (this.#overlapCache !== null) return this.#overlapCache;
    const derived: Interval[] = [];
    const ordered = this.segments();
    for (let i = 0; i < ordered.length; i += 1) {
      const a = ordered[i];
      if (a === undefined) continue;
      for (let j = i + 1; j < ordered.length; j += 1) {
        const b = ordered[j];
        if (b === undefined || b.startMs >= a.endMs) break;
        if (a.label === b.label) continue;
        const width = overlapMs(a, b);
        if (width <= this.cfg.overlapToleranceMs) continue;
        derived.push({ startMs: Math.max(a.startMs, b.startMs), endMs: Math.min(a.endMs, b.endMs) });
      }
    }
    this.#overlapCache = normalizeIntervals([...this.#explicitOverlaps, ...derived]);
    return this.#overlapCache;
  }
}
