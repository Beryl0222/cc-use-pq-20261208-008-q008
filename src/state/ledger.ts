import { createHash } from 'node:crypto';
import { demand, type Begin, type CorrectionBegin, type CorrectionItem,
  type Located, type Sample } from '../protocol/events.js';
import type { Bytes } from '../wire/frames.js';
import { correctionIdentity, resolveCorrection,
  type Correction, type FragmentEvidence, type StoredCorrection } from './corrections.js';

export type SampleEvidence = { sample: Sample; frame: Bytes; payload: Bytes; checksum: string };

interface OpenBatch {
  opener: Begin;
  from: number;
  samples: SampleEvidence[];
  strips: Set<string>;
}

interface OpenCorrection {
  opener: CorrectionBegin;
  from: number;
  fragments: FragmentEvidence[];
  fragmentIds: Set<string>;
}

export interface Edition {
  begin: Begin;
  samples: SampleEvidence[];
  byteRange: Bytes;
  digest: string;
}

export interface Receipt {
  batch: string;
  district: string;
  observed: string;
  outcome: 'published' | 'replay' | 'cancelled' | 'corrected' | 'replayed-correction' | 'cancelled-correction';
  received: number;
  byteRange: Bytes;
  digest: string | null;
  kind: 'edition' | 'correction';
  correction?: string;
  base?: string;
  baseDigest?: string;
}

export const maxBatches = 6000;

function order(left: string, right: string): number {
  return left < right ? -1 : Number(left > right);
}

function shape(open: OpenBatch) {
  return { begin: open.opener, samples: open.samples.map(item => item.sample) };
}

function identify(open: OpenBatch): string {
  return createHash('sha256').update(JSON.stringify(shape(open))).digest('hex');
}

export class Ledger {
  private active: OpenBatch | null = null;
  private openCorrection: OpenCorrection | null = null;
  private registered = new Map<string, Edition>();
  private latestByDistrict = new Map<string, Edition>();
  private correctionRegistry = new Map<string, StoredCorrection>();
  private resolutions = new Map<string, Correction>();
  private terminalOffset = 0;
  private terminalCount = 0;
  private retainedSamples = 0;
  private retainedFragments = 0;
  private chain = '0'.repeat(64);
  readonly receipts: Receipt[] = [];

  get offset(): number { return this.terminalOffset; }
  get sequence(): number { return this.terminalCount; }
  get fingerprint(): string { return this.chain; }

  get editions(): Edition[] {
    return [...this.registered.values()];
  }

  get corrections(): Correction[] {
    return [...this.resolutions.values()].sort((a, b) => a.receipt - b.receipt);
  }

  correctionFor(id: string): Correction {
    const found = this.resolutions.get(id);
    demand(found, 'correction', 0, '找不到已收尾的更正');
    return found;
  }

  /** 以某一版为依赖的全部已收尾更正，按接收顺序返回。 */
  correctionsBasedOn(batch: string): Correction[] {
    return this.corrections.filter(row => row.begin.base === batch);
  }

  current(district?: string): Edition[] {
    if (district !== undefined) {
      const edition = this.latestByDistrict.get(district);
      return edition ? [edition] : [];
    }
    return [...this.latestByDistrict.values()].sort((a, b) => order(a.begin.district,b.begin.district));
  }

  private record(receipt: Receipt): void {
    this.terminalCount++;
    this.terminalOffset = receipt.byteRange.to;
    this.chain = createHash('sha256').update(this.chain).update(JSON.stringify(receipt)).digest('hex');
    this.receipts.push(receipt);
  }

  private begin(located: Located, event: Begin): void {
    const at = located.frame.from;
    demand(!this.active, 'nested-begin', at, '上一个观测批次仍在接收中');
    demand(!this.openCorrection, 'nested-begin', at, '上一笔更正仍在接收中');
    demand(this.terminalCount < maxBatches, 'capacity', at, '已达到本次复核上限');
    this.active = { opener: event, from: at, samples: [], strips: new Set() };
  }

  private append(open: OpenBatch, located: Located, event: Sample): void {
    const at = located.frame.from;
    const seq = open.samples.length + 1;
    demand(event.seq === seq, 'sequence', at, '观测编号不连续');
    demand(seq <= open.opener.count, 'count', at, '超过登记的观测记录数');
    demand(!open.strips.has(event.strip), 'duplicate-strip', at, '一个批次不能重复登记条带');
    open.strips.add(event.strip);
    open.samples.push({ sample: event, frame: located.frame, payload: located.payload, checksum: located.checksum });
  }

  private commit(open: OpenBatch, bytes: Bytes): void {
    demand(open.samples.length === open.opener.count, 'count', bytes.to, '已收观测数量与登记不符');
    const digest = identify(open);
    const { batch, district, observed } = open.opener;
    const previous = this.registered.get(batch);
    if (previous) {
      demand(previous.digest === digest, 'identity-conflict', bytes.to, '批次编号已经绑定不同观测');
      this.record({ batch, district, observed, byteRange: bytes, outcome: 'replay',
        received: open.samples.length, digest, kind: 'edition' });
      return;
    }
    const current = this.latestByDistrict.get(district);
    demand(!current || current.begin.observed < observed, 'observation-order', bytes.to, '同一区域需要更新的观测时刻');
    demand(this.retainedSamples + open.samples.length <= 80_000, 'capacity', bytes.to, '已达到本次观测留存上限');
    const edition = { begin: open.opener, samples: open.samples, byteRange: bytes, digest };
    this.retainedSamples += open.samples.length;
    this.registered.set(batch, edition);
    this.latestByDistrict.set(district, edition);
    this.record({ batch, district, observed, byteRange: bytes, outcome: 'published',
      received: open.samples.length, digest, kind: 'edition' });
  }

  private beginCorrection(located: Located, event: CorrectionBegin): void {
    const at = located.frame.from;
    demand(!this.active, 'nested-begin', at, '上一个观测批次仍在接收中');
    demand(!this.openCorrection, 'nested-begin', at, '上一笔更正仍在接收中');
    demand(this.terminalCount < maxBatches, 'capacity', at, '已达到本次复核上限');
    this.openCorrection = { opener: event, from: at, fragments: [], fragmentIds: new Set() };
  }

  private appendCorrection(open: OpenCorrection, located: Located, event: CorrectionItem): void {
    const at = located.frame.from;
    demand(event.correction === open.opener.correction, 'correction', at, '更正片段与当前更正不符');
    const seq = open.fragments.length + 1;
    demand(event.seq === seq, 'sequence', at, '更正片段编号不连续');
    demand(seq <= open.opener.count, 'count', at, '超过登记的更正片段数');
    demand(!open.fragmentIds.has(event.fragment), 'duplicate-fragment', at, '一笔更正不能重复登记片段');
    open.fragmentIds.add(event.fragment);
    open.fragments.push({ item: event, frame: located.frame, payload: located.payload, checksum: located.checksum });
  }

  /** 重新计算所有更正的适用结果：同版相交冲突、新整版取代与有效区间都由已登记状态确定性推出。 */
  private recomputeCorrections(): void {
    const groups = new Map<string, StoredCorrection[]>();
    for (const stored of this.correctionRegistry.values()) {
      const list = groups.get(stored.begin.base) ?? [];
      list.push(stored);
      groups.set(stored.begin.base, list);
    }
    const next = new Map<string, Correction>();
    for (const [baseId, group] of groups) {
      const base = this.registered.get(baseId);
      if (!base) continue;
      const laterEditions = this.editions
        .filter(edition => edition.begin.district === base.begin.district &&
          edition.begin.observed > base.begin.observed)
        .sort((a, b) => a.begin.observed < b.begin.observed ? -1 : 1);
      for (const stored of group) {
        next.set(stored.begin.correction, resolveCorrection(stored, { base, group, laterEditions }));
      }
    }
    this.resolutions = next;
  }

  private commitCorrection(open: OpenCorrection, bytes: Bytes): void {
    demand(open.fragments.length === open.opener.count, 'count', bytes.to, '已收更正片段与登记不符');
    const { correction, base, digest, observed, count } = open.opener;
    const identity = correctionIdentity(open.opener, open.fragments);
    const known = this.correctionRegistry.get(correction);
    if (known) {
      demand(known.digest === identity, 'identity-conflict', bytes.to, '更正编号已经绑定不同片段');
      this.record({ batch: base, district: this.registered.get(base)?.begin.district ?? '', observed,
        byteRange: bytes, outcome: 'replayed-correction', received: count, digest: identity,
        kind: 'correction', correction, base, baseDigest: digest });
      return;
    }
    const edition = this.registered.get(base);
    demand(edition, 'correction-base', bytes.to, '更正依赖的版本尚未在观测流中登记');
    demand(edition.digest === digest, 'correction-base', bytes.to, '更正依赖的版本摘要与实际版本不符');
    demand(this.retainedFragments + count <= 80_000, 'capacity', bytes.to, '已达到本次更正片段留存上限');
    const receiptNumber = this.terminalCount + 1;
    const stored: StoredCorrection = { begin: open.opener, fragments: open.fragments,
      byteRange: bytes, digest: identity, receipt: receiptNumber };
    this.correctionRegistry.set(correction, stored);
    this.retainedFragments += count;
    this.record({ batch: base, district: edition.begin.district, observed, byteRange: bytes,
      outcome: 'corrected', received: count, digest: identity,
      kind: 'correction', correction, base, baseDigest: digest });
    this.recomputeCorrections();
  }

  private cancelCorrection(open: OpenCorrection, frame: Bytes): void {
    const edition = this.registered.get(open.opener.base);
    this.record({ batch: open.opener.base, district: edition?.begin.district ?? '',
      observed: open.opener.observed, byteRange: { from: open.from, to: frame.to },
      received: open.fragments.length, outcome: 'cancelled-correction', digest: null,
      kind: 'correction', correction: open.opener.correction, base: open.opener.base,
      baseDigest: open.opener.digest });
  }

  apply(located: Located): void {
    const { event, frame } = located;
    if (event.kind === 'begin') { this.begin(located, event); return; }
    if (event.kind === 'correction-begin') { this.beginCorrection(located, event); return; }
    if (event.kind === 'correction-item') {
      const open = this.openCorrection;
      demand(open, 'correction', frame.from, '更正片段没有对应的更正批次');
      this.appendCorrection(open, located, event);
      return;
    }
    if (event.kind === 'correction-commit' || event.kind === 'correction-cancel') {
      const open = this.openCorrection;
      demand(open && event.correction === open.opener.correction,
        'correction', frame.from, '收尾事件与当前更正不符');
      demand(event.count === open.fragments.length, 'count', frame.from, '收尾片段数与暂存片段不一致');
      const byteRange = { from: open.from, to: frame.to };
      if (event.kind === 'correction-commit') this.commitCorrection(open, byteRange);
      else this.cancelCorrection(open, frame);
      this.openCorrection = null;
      return;
    }
    const open = this.active;
    demand(open && (event.kind === 'sample' || event.kind === 'commit' || event.kind === 'cancel') &&
      event.batch === open.opener.batch, 'batch', frame.from, '事件与当前观测批次不符');
    if (event.kind === 'sample') { this.append(open, located, event); return; }
    demand(event.count === open.samples.length, 'count', frame.from, '收尾记录数与暂存记录不一致');
    const byteRange = { from: open.from, to: frame.to };
    if (event.kind === 'commit') {
      this.commit(open, byteRange);
      this.recomputeCorrections();
    } else {
      this.record({ batch: open.opener.batch, district: open.opener.district, observed: open.opener.observed,
        byteRange, received: open.samples.length, outcome: 'cancelled', digest: null, kind: 'edition' });
    }
    this.active = null;
  }

  finish(at: number): void {
    demand(!this.active, 'open-batch', at, '观测流结束时仍有未提交批次');
    demand(!this.openCorrection, 'open-batch', at, '观测流结束时仍有未收尾更正');
  }
}
