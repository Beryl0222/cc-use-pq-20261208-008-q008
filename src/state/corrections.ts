import { createHash } from 'node:crypto';
import type { CorrectionBegin, CorrectionItem, CorrectionState } from '../protocol/events.js';
import type { Bytes } from '../wire/frames.js';
import type { Edition } from './ledger.js';
import { changedRanges, coverEdition, type Span, type Status } from '../view/coverage.js';

export interface FragmentEvidence {
  item: CorrectionItem;
  frame: Bytes;
  payload: Bytes;
  checksum: string;
}

export interface RangeKey {
  sector: string;
  from: number;
  to: number;
}

export interface ConflictSpan extends RangeKey {
  correction: string;
  other: string;
  states: [CorrectionState, CorrectionState];
}

export interface EffectiveRange extends RangeKey {
  correction: string;
  fragment: string;
  state: CorrectionState;
}

export type CorrectionOutcome = 'applied' | 'conflicted' | 'superseded';

export interface Correction {
  begin: CorrectionBegin;
  fragments: FragmentEvidence[];
  byteRange: Bytes;
  digest: string;
  receipt: number;
  outcome: CorrectionOutcome;
  conflicts: ConflictSpan[];
  superseded: RangeKey[];
  effective: EffectiveRange[];
}

export function correctionIdentity(begin: CorrectionBegin, fragments: FragmentEvidence[]): string {
  const shape = { begin, fragments: fragments.map(entry => entry.item) };
  return createHash('sha256').update(JSON.stringify(shape)).digest('hex');
}

export function intersect(left: RangeKey, right: RangeKey): RangeKey | null {
  if (left.sector !== right.sector) return null;
  const from = Math.max(left.from, right.from);
  const to = Math.min(left.to, right.to);
  return from < to ? { sector: left.sector, from, to } : null;
}

/** 从若干区间中减去 cuts，返回剩余的半开区间。 */
export function subtract(bounds: RangeKey, cuts: RangeKey[]): RangeKey[] {
  const relevant = cuts
    .filter(cut => cut.sector === bounds.sector)
    .flatMap(cut => { const hit = intersect(bounds, cut); return hit ? [hit] : []; })
    .sort((a, b) => a.from - b.from || a.to - b.to);
  const pieces: RangeKey[] = [];
  let cursor = bounds.from;
  for (const cut of relevant) {
    if (cut.to <= cursor) continue;
    if (cut.from > cursor) pieces.push({ sector: bounds.sector, from: cursor, to: cut.from });
    cursor = Math.max(cursor, cut.to);
  }
  if (cursor < bounds.to) pieces.push({ sector: bounds.sector, from: cursor, to: bounds.to });
  return pieces;
}

function unionRanges(ranges: RangeKey[]): RangeKey[] {
  const sorted = [...ranges].sort((a, b) => a.sector.localeCompare(b.sector) || a.from - b.from || a.to - b.to);
  const merged: RangeKey[] = [];
  for (const range of sorted) {
    const last = merged.at(-1);
    if (last && last.sector === range.sector && range.from <= last.to) {
      last.to = Math.max(last.to, range.to);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

export interface StoredCorrection {
  begin: CorrectionBegin;
  fragments: FragmentEvidence[];
  byteRange: Bytes;
  digest: string;
  receipt: number;
}

/** 同一旧版上的两笔更正：状态一致的相交可合并，状态不一致的相交列为待处理冲突。 */
function conflictsAmong(group: StoredCorrection[]): ConflictSpan[] {
  const conflicts: ConflictSpan[] = [];
  for (let i = 0; i < group.length; i++) {
    for (let j = i + 1; j < group.length; j++) {
      const left = group[i];
      const right = group[j];
      for (const a of left.fragments) {
        for (const b of right.fragments) {
          const overlap = intersect(a.item, b.item);
          if (overlap && a.item.state !== b.item.state) {
            conflicts.push({ ...overlap, correction: left.begin.correction, other: right.begin.correction,
              states: [a.item.state, b.item.state] });
          }
        }
      }
    }
  }
  return conflicts.sort((a, b) => a.sector.localeCompare(b.sector) || a.from - b.from ||
    a.correction.localeCompare(b.correction));
}

/** 后到的新整版在哪些区间改变了旧版覆盖；这些区间不得静默套用旧更正。 */
function supersededRanges(base: Edition, laterEditions: Edition[], stored: StoredCorrection): RangeKey[] {
  const changed: RangeKey[] = [];
  for (const edition of laterEditions) {
    for (const entry of stored.fragments) {
      const { sector, from, to } = entry.item;
      for (const range of changedRanges(base, edition, sector, from, to)) {
        changed.push({ sector, from: range.from, to: range.to });
      }
    }
  }
  return unionRanges(changed);
}

export interface ResolutionInputs {
  base: Edition;
  group: StoredCorrection[];
  laterEditions: Edition[];
}

export function resolveCorrection(stored: StoredCorrection, inputs: ResolutionInputs): Correction {
  const peerConflicts = conflictsAmong(inputs.group)
    .filter(conflict => conflict.correction === stored.begin.correction || conflict.other === stored.begin.correction);
  const superseded = supersededRanges(inputs.base, inputs.laterEditions, stored);
  const conflictCuts = peerConflicts.map(({ sector, from, to }) => ({ sector, from, to }));
  const effective: EffectiveRange[] = [];
  for (const entry of stored.fragments) {
    const item = entry.item;
    const remaining = subtract({ sector: item.sector, from: item.from, to: item.to },
      [...conflictCuts, ...superseded]);
    for (const range of remaining) {
      effective.push({ ...range, correction: stored.begin.correction, fragment: item.fragment, state: item.state });
    }
  }
  const outcome: CorrectionOutcome = peerConflicts.length > 0 ? 'conflicted'
    : effective.length === 0 ? 'superseded' : 'applied';
  return { begin: stored.begin, fragments: stored.fragments, byteRange: stored.byteRange,
    digest: stored.digest, receipt: stored.receipt, outcome, conflicts: peerConflicts,
    superseded, effective };
}

export interface EffectiveSpan extends Span {
  origin: 'edition' | 'correction';
}

function sameSupport(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function supportKey(range: EffectiveRange): string {
  return range.correction + '/' + range.fragment;
}

/**
 * 当前覆盖：已收尾且仍然有效的更正片段覆盖旧版结论，其余范围保留原观测出处。
 * 冲突区间与被新整版取代的区间不参与覆盖，留给交接待办。
 */
export function effectiveCoverage(base: Edition, corrections: Correction[], request: RangeKey): {
  district: string;
  batch: string;
  digest: string;
  spans: EffectiveSpan[];
  lengths: Record<Status, number>;
  replaced: EffectiveRange[];
} {
  const active = corrections.flatMap(correction =>
    correction.outcome === 'applied' || correction.outcome === 'conflicted'
      ? correction.effective.map(range => ({ ...range })) : []);
  const clipped = active
    .map(range => { const hit = intersect(range, request); return hit ? { ...range, ...hit } : null; })
    .filter((range): range is EffectiveRange => range !== null)
    .sort((a, b) => a.from - b.from || a.to - b.to);
  const baseSpans = coverEdition(base, request.sector, request.from, request.to);
  const points = [...new Set([request.from, request.to,
    ...baseSpans.flatMap(span => [span.from, span.to]),
    ...clipped.flatMap(range => [range.from, range.to])])].sort((a, b) => a - b);
  const spans: EffectiveSpan[] = [];
  let baseIndex = 0;
  for (let index = 0; index + 1 < points.length; index++) {
    const from = points[index];
    const to = points[index + 1];
    const covering = clipped.filter(range => range.from <= from && range.to >= to);
    let span: EffectiveSpan;
    if (covering.length > 0) {
      const state = covering[0].state as Status;
      span = { from, to, state, support: covering.map(supportKey).sort(), origin: 'correction' };
    } else {
      const base = (() => {
        while (baseIndex < baseSpans.length && baseSpans[baseIndex].to <= from) baseIndex++;
        return baseSpans[baseIndex];
      })();
      span = { from, to, state: base?.state ?? 'empty',
        support: base ? [...base.support] : [], origin: 'edition' };
    }
    const previous = spans.at(-1);
    if (previous && previous.origin === span.origin && previous.state === span.state &&
      sameSupport(previous.support, span.support)) {
      previous.to = to;
    } else {
      spans.push(span);
    }
  }
  const lengths: Record<Status, number> = { empty: 0, unknown: 0, clear: 0, drift: 0, disputed: 0 };
  for (const span of spans) lengths[span.state] += span.to - span.from;
  return { district: base.begin.district, batch: base.begin.batch, digest: base.digest,
    spans, lengths, replaced: clipped };
}
