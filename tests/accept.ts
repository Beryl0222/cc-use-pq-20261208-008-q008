import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { batch, day, desk, intake, material, scratch, sha, wire } from './fixtures.js';

const program = fileURLToPath(new URL('../src/cli.js',import.meta.url));

function cli(...args: string[]) {
  return JSON.parse(execFileSync(process.execPath,[program,...args],{encoding:'utf8'}));
}

await scratch(async directory=>{
  assert.ok(cli().commands.includes('handoff'));
  const initial = intake();
  const encoded = join(directory,'observations.ice');
  const events = await material(directory,'events.json',JSON.stringify(initial));
  const through = wire(initial).length;
  assert.equal(cli('encode','--events',events,'--output',encoded).written,through);

  const report = join(directory,'shift.json');
  const config = await material(directory,'desk.json',JSON.stringify(desk(2)));
  const shift = cli('handoff','--file',encoded,'--desk',config,'--save',report,'--chunk','1');
  assert.equal(shift.through,through);
  assert.equal(JSON.parse(await readFile(report,'utf8')).desk,'night');
  assert.equal(shift.work[0].action,'recheck-overlap');
  assert.equal(shift.sources[0].strip,'band1');
  const proof = join(directory,'proof.json');
  const certificate = cli('certify','--file',encoded,'--district','north','--sector','east',
    '--from','6','--to','18','--save',proof);
  const cursor = join(directory,'cursor.json');
  assert.equal(cli('inspect','--file',encoded,'--save',cursor).cursor.offset,through);

  const later = batch('recheck',day(9));
  const suffix = wire(later);
  await appendFile(encoded,suffix.subarray(0,-2));
  const broken = cli('inspect','--file',encoded,'--cursor',cursor,'--salvage','yes');
  assert.equal(broken.failure.issue,'truncated');
  assert.equal(broken.cursor.offset,through);
  assert.equal(broken.newlySeen.length,0);
  assert.equal(cli('verify','--file',encoded,'--proof',proof).digest,certificate.digest);
  await appendFile(encoded,suffix.subarray(-2));
  const reopened = cli('inspect','--file',encoded,'--cursor',cursor,'--chunk','3');
  assert.deepEqual(reopened.newlySeen.map((item: {batch:string})=>item.batch),['recheck']);
  assert.equal(reopened.summaries[0].batch,'recheck');
  const evidence = cli('evidence','--file',encoded,'--batch','intake','--strip','band2');
  assert.equal(JSON.parse(evidence.raw).state,'drift');

  const bytes = await readFile(encoded);
  const slabs = [bytes.subarray(0,75),bytes.subarray(75,250),bytes.subarray(250)];
  const records = [];
  for (const [i,slab] of slabs.entries()) {
    const name = 'piece'+i;
    await material(directory,name,slab);
    records.push({name,bytes:slab.length,hash:sha(slab)});
  }
  const manifest = await material(directory,'parts.json',JSON.stringify({version:1,name:'import',parts:records}));
  const apr = cli('parts','--file',manifest,'--from','70','--to','257','--chunk','2');
  assert.equal(apr.receipts.length,2);
  assert.deepEqual(apr.parts.map((item: {part:string})=>item.part),['piece0','piece1','piece2']);
  assert.equal(cli('diagnose','--file',encoded,'--chunks','1,127,65536').identical,true);

  const invalid = spawnSync(process.execPath,[program,'locate','--file',encoded,'--from','9','--to','8'],{encoding:'utf8'});
  assert.equal(invalid.status,2);
  assert.equal(JSON.parse(invalid.stderr).issue,'to');

  // 复核更正：旧版 -> 两笔部分相交的更正 -> 次日新整版，经真实命令核对适用区间与待办
  const baseDigest = cli('coverage','--file',encoded,'--batch','intake','--sector','east',
    '--from','0','--to','1').digest;
  const correctionEvents = [
    {kind:'correction-begin',correction:'fixA',base:'intake',digest:baseDigest,observed:day(9),count:1},
    {kind:'correction-item',correction:'fixA',seq:1,fragment:'a1',sector:'east',from:2,to:10,
      state:'empty',note:'复核确认缺测'},
    {kind:'correction-commit',correction:'fixA',count:1},
    {kind:'correction-begin',correction:'fixB',base:'intake',digest:baseDigest,observed:day(9),count:1},
    {kind:'correction-item',correction:'fixB',seq:1,fragment:'b1',sector:'east',from:6,to:12,
      state:'drift',note:'相交且部分分歧'},
    {kind:'correction-commit',correction:'fixB',count:1},
  ];
  await material(directory,'corrections-events.json',JSON.stringify(correctionEvents));
  const correctionBytes = wire(correctionEvents as never);
  const corrected = join(directory,'corrected.ice');
  // 只以最初的 intake 整版为更正依赖，避免混入后续 recheck 整版的取代影响
  const intakePrefix = (await readFile(encoded)).subarray(0,through);
  await material(directory,'corrected.ice',Buffer.concat([intakePrefix,correctionBytes]));
  const list = cli('corrections','--file',corrected,'--chunk','1');
  assert.deepEqual(list.map((item:{outcome:string})=>item.outcome),['conflicted','conflicted']);
  const fixB = cli('correction','--file',corrected,'--correction','fixB');
  assert.deepEqual(fixB.conflicts.map((c:{from:number;to:number})=>[c.from,c.to]),[[6,10]]);
  assert.deepEqual(fixB.effective.map((r:{from:number;to:number;state:string})=>[r.from,r.to,r.state]),
    [[10,12,'drift']]);
  const effective = cli('effective','--file',corrected,'--batch','intake','--sector','east',
    '--from','0','--to','12','--chunk','7');
  assert.equal(JSON.stringify(effective),JSON.stringify(
    cli('effective','--file',corrected,'--batch','intake','--sector','east','--from','0','--to','12','--chunk','65536')));
  assert.ok(effective.spans.some((s:{from:number;to:number;origin:string}) =>
    s.from===6 && s.to===8 && s.origin==='edition'));
  assert.ok(effective.spans.some((s:{from:number;to:number;origin:string}) =>
    s.from===8 && s.to===10 && s.origin==='edition'));
  const correctionProof = cli('correctionEvidence','--file',corrected,'--correction','fixA','--fragment','a1');
  assert.equal(JSON.parse(correctionProof.raw).state,'empty');
  const handoffCorrections = cli('handoff','--file',corrected,'--desk',config);
  assert.equal(handoffCorrections.totals.correctionConflicts,1);
  assert.ok(handoffCorrections.corrections.some((p:{kind:string;evidence:{other?:string}}) =>
    p.kind==='correction-conflict' && p.evidence.other==='fixB'));
  // 次日新整版改变范围后，旧更正被标记取代且不静默套用
  const redo = batch('redo',day(10));
  const fullStream = join(directory,'full.ice');
  await material(directory,'full.ice',Buffer.concat([Buffer.from(await readFile(corrected)),wire(redo)]));
  const afterRedo = cli('corrections','--file',fullStream);
  assert.ok(afterRedo.some((c:{correction:string;supersededCount:number}) =>
    c.correction==='fixA' && c.supersededCount>0));
  assert.deepEqual(cli('diagnose','--file',fullStream,'--chunks','1,127,4096').identical,true);
  process.stdout.write('冻结覆盖、收据恢复、交接反馈、更正适用与原文分片出处均通过实际命令验证\n');
});
