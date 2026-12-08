import { demand, key } from '../protocol/events.js';
import type { Ledger } from '../state/ledger.js';
import { effectiveCoverage, type Correction, type RangeKey } from '../state/corrections.js';

const order = (a: RangeKey, b: RangeKey) => a.sector.localeCompare(b.sector) || a.from - b.from || a.to - b.to;

function baseOf(ledger: Ledger, correction: Correction) {
  const baseId = correction.begin.base;
  const edition = ledger.editions.find(row => row.begin.batch === baseId);
  demand(edition, 'correction-base', 0, '更正依赖的版本已找不到');
  return edition;
}

function detail(ledger: Ledger, correction: Correction) {
  const edition = baseOf(ledger, correction);
  return {
    correction: correction.begin.correction,
    base: { batch: edition.begin.batch, digest: edition.digest,
      declaredDigest: correction.begin.digest, matches: edition.digest === correction.begin.digest },
    observed: correction.begin.observed,
    receipt: correction.receipt,
    outcome: correction.outcome,
    byteRange: correction.byteRange,
    digest: correction.digest,
    fragments: correction.fragments.map(({ item, frame, payload, checksum }) => ({
      fragment: item.fragment, sector: item.sector, from: item.from, to: item.to,
      state: item.state, note: item.note, frame, payload, checksum,
    })),
    effective: [...correction.effective].sort(order),
    conflicts: [...correction.conflicts].sort(order),
    superseded: [...correction.superseded].sort(order),
  };
}

export function correctionReport(ledger: Ledger, id: string) {
  return detail(ledger, ledger.correctionFor(key(id, 'correction', 0)));
}

export function correctionList(ledger: Ledger, district?: string) {
  return ledger.corrections
    .filter(correction => {
      if (district === undefined) return true;
      return baseOf(ledger, correction).begin.district === district;
    })
    .map(correction => {
      const edition = baseOf(ledger, correction);
      return {
        correction: correction.begin.correction,
        district: edition.begin.district,
        base: edition.begin.batch,
        baseDigest: edition.digest,
        observed: correction.begin.observed,
        receipt: correction.receipt,
        outcome: correction.outcome,
        effectiveLength: correction.effective.reduce((sum, range) => sum + range.to - range.from, 0),
        conflictCount: correction.conflicts.length,
        supersededCount: correction.superseded.length,
        byteRange: correction.byteRange,
      };
    });
}

export function effectiveReport(ledger: Ledger, baseId: string, sector: string, from: number, to: number) {
  const edition = ledger.editions.find(row => row.begin.batch === baseId);
  demand(edition, 'batch', 0, '找不到已提交观测批次');
  const corrections = ledger.correctionsBasedOn(baseId);
  const result = effectiveCoverage(edition, corrections, { sector, from, to });
  return {
    ...result,
    request: { sector, from, to },
    retained: result.spans
      .filter(span => span.origin === 'edition')
      .map(span => ({ sector, from: span.from, to: span.to, state: span.state, support: span.support })),
    correctionStatuses: corrections.map(correction => ({
      correction: correction.begin.correction, outcome: correction.outcome,
      conflicts: correction.conflicts.length, superseded: correction.superseded.length,
    })),
  };
}

export interface PendingPrompt {
  kind: 'correction-conflict' | 'correction-superseded';
  correction: string;
  base: string;
  district: string;
  sector: string;
  from: number;
  to: number;
  detail: string;
  evidence: { correction: string; other?: string; states?: [string, string] };
}

/** 交接待办：同版更正互相矛盾的区间，以及被新整版改写、不得静默套用的区间。 */
export function pendingPrompts(ledger: Ledger): PendingPrompt[] {
  const prompts: PendingPrompt[] = [];
  const seenConflicts = new Set<string>();
  for (const correction of ledger.corrections) {
    const edition = baseOf(ledger, correction);
    for (const conflict of correction.conflicts) {
      const key = [conflict.correction, conflict.other, conflict.sector, conflict.from, conflict.to].join('|');
      if (seenConflicts.has(key)) continue;
      seenConflicts.add(key);
      prompts.push({
        kind: 'correction-conflict', correction: conflict.correction, base: edition.begin.batch,
        district: edition.begin.district, sector: conflict.sector, from: conflict.from, to: conflict.to,
        detail: `更正 ${conflict.correction} 与 ${conflict.other} 对同一区间给出不一致状态，仅可合并已证明一致的部分`,
        evidence: { correction: conflict.correction, other: conflict.other, states: conflict.states },
      });
    }
    for (const range of correction.superseded) {
      prompts.push({
        kind: 'correction-superseded', correction: correction.begin.correction, base: edition.begin.batch,
        district: edition.begin.district, sector: range.sector, from: range.from, to: range.to,
        detail: `更正 ${correction.begin.correction} 的该区间已被更新整版改变，旧更正未静默套用，需人工确认`,
        evidence: { correction: correction.begin.correction },
      });
    }
  }
  return prompts.sort((a, b) => a.kind.localeCompare(b.kind) || a.district.localeCompare(b.district) ||
    a.sector.localeCompare(b.sector) || a.from - b.from);
}
