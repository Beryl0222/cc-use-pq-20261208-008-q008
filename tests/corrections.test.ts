import assert from 'node:assert/strict';
import test from 'node:test';
import { scan } from '../src/run/scan.js';
import { wire, day, batch, intake, atEvery, scratch, material } from './fixtures.js';
import type { Event } from '../src/protocol/events.js';
import { Ledger } from '../src/state/ledger.js';
import { effectiveCoverage } from '../src/state/corrections.js';
import { correctionList, correctionReport, effectiveReport, pendingPrompts } from '../src/view/corrections.js';
import { editionFor, timeline } from '../src/view/audit.js';

const correctionBegin = (correction: string, base: string, digest: string, count: number, observed = day(8)): Event =>
  ({ kind: 'correction-begin', correction, base, digest, observed, count });
const correctionItem = (correction: string, seq: number, fragment: string, range: [number, number],
  state: 'empty' | 'unknown' | 'clear' | 'drift', sector = 'east'): Event =>
  ({ kind: 'correction-item', correction, seq, fragment, sector, from: range[0], to: range[1], state, note: '复核更正' });
const correctionEnd = (correction: string, count: number, kind: 'correction-commit' | 'correction-cancel' = 'correction-commit'): Event =>
  ({ kind, correction, count });

async function ledgerOf(events: Event[], widths = [1, 7, 4096]): Promise<Ledger> {
  const bytes = wire(events);
  const ledgers = await Promise.all(widths.map(width => scan(atEvery(bytes, width)).then(r => r.ledger)));
  for (const ledger of ledgers) {
    assert.deepEqual(ledger.receipts, ledgers[0].receipts);
    assert.equal(ledger.fingerprint, ledgers[0].fingerprint);
    assert.deepEqual(ledger.corrections.map(c => ({
      id: c.begin.correction, outcome: c.outcome, effective: c.effective,
      conflicts: c.conflicts, superseded: c.superseded,
    })), ledgers[0].corrections.map(c => ({
      id: c.begin.correction, outcome: c.outcome, effective: c.effective,
      conflicts: c.conflicts, superseded: c.superseded,
    })));
  }
  return ledgers[0];
}

test('更正必须绑定具体版本摘要；未登记或摘要不符的依赖被拒绝', async () => {
  const base = await scan([wire(intake())]).then(r => r.ledger);
  const digest = base.editions[0].digest;
  const good = [...intake(),
    correctionBegin('fix1', 'intake', digest, 1),
    correctionItem('fix1', 1, 'frag1', [2, 6], 'empty'),
    correctionEnd('fix1', 1),
  ];
  const ledger = await ledgerOf(good);
  assert.equal(ledger.corrections[0].outcome, 'applied');
  assert.deepEqual(ledger.receipts.at(-1)?.outcome, 'corrected');

  const badDigestEvents = [...intake(),
    correctionBegin('bad', 'intake', 'a'.repeat(64), 1),
    correctionItem('bad', 1, 'frag1', [2, 6], 'empty'),
    correctionEnd('bad', 1),
  ];
  await assert.rejects(scan([wire(badDigestEvents)]), /版本摘要与实际版本不符/);

  const unknownBase = [
    correctionBegin('orphan', 'missing', digest, 1),
    correctionItem('orphan', 1, 'frag1', [2, 6], 'empty'),
    correctionEnd('orphan', 1),
  ];
  await assert.rejects(scan([wire(unknownBase)]), /依赖的版本尚未在观测流中登记/);
});

test('只有完整收尾的更正才影响当前覆盖，未涉及范围保留原观测出处', async () => {
  const base = await scan([wire(intake())]).then(r => r.ledger);
  const digest = base.editions[0].digest;
  const events = [...intake(),
    correctionBegin('fix1', 'intake', digest, 1),
    correctionItem('fix1', 1, 'frag1', [2, 8], 'empty'),
    correctionEnd('fix1', 1),
    // 未收尾的更正绝不进入覆盖
    correctionBegin('open', 'intake', digest, 1),
    correctionItem('open', 1, 'fragx', [8, 10], 'drift'),
  ];
  const { ledger, failure } = await scan(atEvery(wire(events), 5), true);
  assert.equal(failure?.issue, 'open-batch');
  assert.equal(ledger.corrections.length, 1);

  const edition = editionFor(ledger, 'intake');
  const result = effectiveReport(ledger, 'intake', 'east', 0, 19);
  assert.deepEqual(result.spans.filter(s => s.origin === 'correction').map(s => [s.from, s.to, s.state]),
    [[2, 8, 'empty']]);
  // 未涉及的 0-2 缺测、8-12 原争议等仍引用原条带
  const retained = result.retained.map(s => [s.from, s.to, s.state]);
  assert.deepEqual(retained, [[0, 2, 'empty'], [8, 12, 'disputed'], [12, 15, 'drift'], [15, 19, 'unknown']]);
  assert.ok(result.spans.find(s => s.from === 8 && s.to === 12)?.support.includes('band1'));
  void edition;
});

test('两笔基于同一旧版的更正相交：一致部分可合并，不一致部分列为冲突待处理', async () => {
  const base = await scan([wire(intake())]).then(r => r.ledger);
  const digest = base.editions[0].digest;
  const events = [...intake(),
    // fixA: 2-10 改判 empty
    correctionBegin('fixA', 'intake', digest, 1),
    correctionItem('fixA', 1, 'a1', [2, 10], 'empty'),
    correctionEnd('fixA', 1),
    // fixB: 6-12 中 6-10 与 fixA 相交：6-8 同为 empty（可合并），8-10 fixB 判 drift（冲突）
    correctionBegin('fixB', 'intake', digest, 2),
    correctionItem('fixB', 1, 'b1', [6, 8], 'empty'),
    correctionItem('fixB', 2, 'b2', [8, 12], 'drift'),
    correctionEnd('fixB', 2),
  ];
  const ledger = await ledgerOf(events);
  const fixA = ledger.correctionFor('fixA');
  const fixB = ledger.correctionFor('fixB');
  assert.equal(fixA.outcome, 'conflicted');
  assert.equal(fixB.outcome, 'conflicted');
  assert.deepEqual(fixA.conflicts.map(c => [c.from, c.to, c.states]), [[8, 10, ['empty', 'drift']]]);
  // 冲突区间从有效覆盖中剔除；可证明一致的 6-8 仍合并有效
  const aEffective = fixA.effective.map(r => [r.from, r.to, r.state]);
  const bEffective = fixB.effective.map(r => [r.from, r.to, r.state]);
  assert.deepEqual(aEffective, [[2, 8, 'empty']]);
  assert.deepEqual(bEffective, [[6, 8, 'empty'], [10, 12, 'drift']]);

  const result = effectiveReport(ledger, 'intake', 'east', 0, 12);
  // 8-10 冲突未套用，保留旧版争议结论（band1 clear 与 band2 drift 重叠）等待人工处理
  const conflictHole = result.spans.find(s => s.from === 8 && s.to === 10);
  assert.equal(conflictHole?.origin, 'edition');
  assert.equal(conflictHole?.state, 'disputed');
  assert.deepEqual(conflictHole?.support, ['band1', 'band2']);
  const prompts = pendingPrompts(ledger).filter(p => p.kind === 'correction-conflict');
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].correction, 'fixA');
  assert.equal(prompts[0].evidence.other, 'fixB');
  // 两笔更正自身的报告都能定位到同一冲突区间，不会有一方静默生效
  assert.deepEqual(ledger.correctionFor('fixA').conflicts.map(c => c.from), [8]);
  assert.deepEqual(ledger.correctionFor('fixB').conflicts.map(c => c.from), [8]);
});

test('后到的新整版改变某范围后，旧更正不得静默套用：标记 superseded 并保留人工提示', async () => {
  const base = await scan([wire(intake())]).then(r => r.ledger);
  const digest = base.editions[0].digest;
  const events = [...intake(),
    correctionBegin('fix1', 'intake', digest, 1),
    correctionItem('fix1', 1, 'frag1', [2, 12], 'empty'),
    correctionEnd('fix1', 1),
    // 新版观测（次日），覆盖并改变 2-12 的部分区间
    ...batch('newedition', day(9)),
  ];
  // batch() 默认样本 band1 east 0-10 clear；与旧版在 2-12 的差异会改变 fix1 的部分区间
  const ledger = await ledgerOf(events);
  const fix = ledger.correctionFor('fix1');
  assert.ok(fix.superseded.length > 0);
  assert.equal(fix.outcome, 'applied'); // 无同版冲突；被新版改写的区间从有效范围剔除
  // 旧更正只针对 intake，effective 中被新版改写的区间被剔除，未改写部分仍有效
  const stillBase = effectiveCoverage(editionFor(ledger, 'intake'), ledger.correctionsBasedOn('intake'),
    { sector: 'east', from: 0, to: 12 });
  for (const span of stillBase.spans) {
    for (const cut of fix.superseded) {
      if (cut.sector === 'east') assert.ok(span.to <= cut.from || span.from >= cut.to || span.origin === 'edition');
    }
  }
  const prompts = pendingPrompts(ledger).filter(p => p.kind === 'correction-superseded');
  assert.ok(prompts.some(p => p.correction === 'fix1'));
  // 当前覆盖视图以最新整版为准
  assert.deepEqual(ledger.current('north').map(e => e.begin.batch), ['newedition']);
});

test('新整版完全取代后旧更正转为 superseded；同版重传只产生重放收据且解析不变', async () => {
  const base = await scan([wire(intake())]).then(r => r.ledger);
  const digest = base.editions[0].digest;
  const correction = [
    correctionBegin('fix1', 'intake', digest, 1),
    correctionItem('fix1', 1, 'frag1', [2, 5], 'empty'),
    correctionEnd('fix1', 1),
  ];
  const events = [...intake(), ...correction, ...correction];
  const ledger = await ledgerOf(events);
  assert.deepEqual(ledger.receipts.filter(r => r.kind === 'correction').map(r => r.outcome),
    ['corrected', 'replayed-correction']);
  assert.equal(ledger.corrections.length, 1);
  assert.equal(ledger.corrections[0].digest, ledger.receipts.at(-1)?.digest);

  // 构造一个把更正区间 2-5 全部改写的新整版：旧版 2-5 为 clear，新版在该处改为 drift
  const coveringEdition: Event[] = [
    { kind: 'begin', batch: 'redo', district: 'north', observed: day(9), count: 1 },
    { kind: 'sample', batch: 'redo', seq: 1, strip: 'band9', sector: 'east', from: 0, to: 10, state: 'drift', note: '次日整版' },
    { kind: 'commit', batch: 'redo', count: 1 },
  ];
  const replaced = await ledgerOf([...intake(), ...correction, ...coveringEdition]);
  const fix = replaced.correctionFor('fix1');
  assert.equal(fix.outcome, 'superseded');
  assert.deepEqual(fix.effective, []);
  assert.deepEqual(fix.superseded.map(r => [r.from, r.to]), [[2, 5]]);
  assert.ok(pendingPrompts(replaced).some(p => p.kind === 'correction-superseded' && p.correction === 'fix1'));
  // 被完全取代后，旧版查询在该区间完全保留原观测，不混入更正
  const overlay = effectiveReport(replaced, 'intake', 'east', 0, 6);
  assert.ok(overlay.spans.every(span => span.origin === 'edition'));
});

test('取消的更正有收据但不影响覆盖，片段编号与字段错误被拒绝', async () => {
  const base = await scan([wire(intake())]).then(r => r.ledger);
  const digest = base.editions[0].digest;
  const events = [...intake(),
    correctionBegin('dropped', 'intake', digest, 1),
    correctionItem('dropped', 1, 'frag1', [2, 5], 'empty'),
    correctionEnd('dropped', 1, 'correction-cancel'),
  ];
  const ledger = await ledgerOf(events);
  assert.equal(ledger.corrections.length, 0);
  assert.equal(ledger.receipts.at(-1)?.outcome, 'cancelled-correction');
  assert.equal(effectiveReport(ledger, 'intake', 'east', 0, 10)
    .spans.every(s => s.origin === 'edition'), true);

  const badSeq = [...intake(),
    correctionBegin('x', 'intake', digest, 2),
    correctionItem('x', 2, 'frag1', [2, 5], 'empty'),
  ];
  await assert.rejects(scan([wire(badSeq)]), /不连续/);
  const badState = [...intake(),
    correctionBegin('y', 'intake', digest, 1),
    correctionItem('y', 1, 'frag1', [2, 5], 'disputed' as never),
  ];
  await assert.rejects(scan([wire(badState)]), /未知更正状态/);
});

test('历史回看可定位被替换与仍有效的依据，更正清单和报告保留版本绑定', async () => {
  const base = await scan([wire(intake())]).then(r => r.ledger);
  const digest = base.editions[0].digest;
  const events = [...intake(),
    correctionBegin('fix1', 'intake', digest, 1),
    correctionItem('fix1', 1, 'frag1', [2, 8], 'empty'),
    correctionEnd('fix1', 1),
  ];
  const ledger = await ledgerOf(events);
  const history = timeline(ledger, 'north');
  assert.equal(history[0].corrections[0].correction, 'fix1');
  assert.deepEqual(history[0].corrections[0].effective.map(r => [r.from, r.to]), [[2, 8]]);

  const list = correctionList(ledger);
  assert.equal(list[0].base, 'intake');
  assert.equal(list[0].baseDigest, digest);
  const report = correctionReport(ledger, 'fix1');
  assert.equal(report.base.matches, true);
  assert.deepEqual(report.fragments.map(f => [f.fragment, f.from, f.to, f.state]),
    [['frag1', 2, 8, 'empty']]);
  assert.ok(report.fragments[0].payload.from > 0 && report.fragments[0].checksum.length === 8);
});

test('逐字节与成块回放对适用区间、证据来源和冲突结果给出完全一致的结论', async () => {
  await scratch(async directory => {
    const base = await scan([wire(intake())]).then(r => r.ledger);
    const digest = base.editions[0].digest;
    const events: Event[] = [...intake(),
      correctionBegin('fixA', 'intake', digest, 1),
      correctionItem('fixA', 1, 'a1', [2, 10], 'empty'),
      correctionEnd('fixA', 1),
      correctionBegin('fixB', 'intake', digest, 1),
      correctionItem('fixB', 1, 'b1', [6, 12], 'drift'),
      correctionEnd('fixB', 1),
    ];
    const bytes = wire(events);
    const path = await material(directory, 'stream.ice', bytes);
    const widths = [1, 3, 64, 65536];
    const snapshots = await Promise.all(widths.map(async width => {
      const { ledger } = await scan(atEvery(bytes, width));
      return {
        fingerprint: ledger.fingerprint,
        receipts: ledger.receipts,
        corrections: ledger.corrections.map(c => ({
          id: c.begin.correction, outcome: c.outcome, digest: c.digest,
          effective: c.effective, conflicts: c.conflicts, superseded: c.superseded,
          fragments: c.fragments.map(f => ({ frame: f.frame, payload: f.payload, checksum: f.checksum })),
        })),
        report: effectiveReport(ledger, 'intake', 'east', 0, 19),
      };
    }));
    for (let i = 1; i < snapshots.length; i++) {
      assert.deepEqual(snapshots[i], snapshots[0]);
    }
    assert.ok(path);
  });
});
