import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { first, league, packet, second, starting, third } from '../examples/sample.js';
import { decodeArchive, encodeArchive } from '../src/bundle/archive.js';
import { boundedFile, saveResult } from '../src/desk/files.js';

async function workspace(t:TestContext) {
  const folder=await mkdtemp(join(tmpdir(),'pitch-ledger-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const paths=Object.fromEntries(['schedule','first','second','third','preview','archive','report','draft','edit'].map(
    name=>[name,join(folder,name)]));
  await writeFile(paths.schedule,JSON.stringify(league));
  await writeFile(paths.first,packet());
  await writeFile(paths.second,packet(second));
  await writeFile(paths.third,packet(third));
  await writeFile(paths.preview,packet(starting()));
  return {folder,...paths} as Record<string,string>;
}

function cli(args:string[],status=0) {
  const run=spawnSync(process.execPath,['dist/src/main.js',...args],{encoding:'utf8',timeout:7000});
  if (run.error) {
    throw run.error;
  }
  assert.equal(run.status,status,run.stdout+'\n'+run.stderr);
  return JSON.parse(status===1 ? run.stderr : run.stdout);
}

test('command help names the real offline ingest, inspection and verification paths',()=>{
  const help=cli(['--help']);
  assert.equal(help.usage,'npm start -- COMMAND');
  assert.ok(help.commands.includes('archive SCHEDULE ARCHIVE [BUNDLE...]'));
  assert.ok(help.commands.includes('check ARCHIVE REPORT'));
  assert.ok(help.commands.includes('players ARCHIVE MATCH'));
  assert.equal(cli(['review'],1).reason,'invalid');
  assert.equal(cli(['unknown'],1).reason,'invalid');
});

test('normal CLI archive, display, review and replay agree on the same byte evidence',async t=>{
  const f=await workspace(t);
  const built=cli(['archive',f.schedule,f.archive,f.first,f.second,f.first]);
  assert.equal(built.fixtures,2);
  assert.equal(built.bytes,(await readFile(f.archive)).length);
  const records=cli(['inventory',f.archive]);
  assert.equal(records.packets.length,2);
  const firstRecord=records.packets.find((row:{fixture:string})=>row.fixture==='creek-bay');
  assert.equal(firstRecord.appearances,2);
  assert.equal(firstRecord.bytes,(await readFile(f.first)).length);
  const output=cli(['review',f.archive,f.report]);
  const saved=JSON.parse(await readFile(f.report,'utf8'));
  assert.equal(saved.fingerprint,output.fingerprint);
  assert.equal(saved.duplicates,1);
  assert.equal(saved.matches[0].fingerprint,firstRecord.checksum);
  assert.deepEqual(saved.coverage[0].pending,['bay-pine']);
  assert.equal(cli(['check',f.archive,f.report]).matches,true);
});

test('invalid match bytes do not replace an earlier valid archive or cause points to disappear',async t=>{
  const f=await workspace(t);
  cli(['archive',f.schedule,f.archive,f.first,f.second]);
  const saved=await readFile(f.archive);
  const bad=join(f.folder,'truncated');
  await writeFile(bad,packet().subarray(0,-9));
  const result=cli(['archive',f.schedule,f.archive,bad,f.second],1);
  assert.equal(result.reason,'invalid');
  assert.match(result.error,/declared size/);
  assert.deepEqual(await readFile(f.archive),saved);
  assert.equal(cli(['group',f.archive,'a']).rows[0].points,4);
  const leftover=(await readdir(f.folder)).filter(name=>name.endsWith('.tmp'));
  assert.deepEqual(leftover,[]);
});

test('a verifiable report identifies the first incorrect point or malformed source',async t=>{
  const f=await workspace(t);
  cli(['archive',f.schedule,f.archive,f.first,f.second]);
  cli(['review',f.archive,f.report]);
  const saved=JSON.parse(await readFile(f.report,'utf8'));
  saved.matches[0].events[1].score=[8,0];
  await writeFile(f.report,JSON.stringify(saved));
  const data=cli(['check',f.archive,f.report],2);
  assert.equal(data.matches,false);
  assert.equal(data.firstDifference,'report.matches[0].events[1].score[0]');
  const broken=Buffer.from(await readFile(f.archive));
  broken[broken.length-1]^=4;
  await writeFile(f.archive,broken);
  assert.equal(cli(['review',f.archive,f.report],1).reason,'invalid');
  assert.equal(JSON.parse(await readFile(f.report,'utf8')).matches[0].events[1].score[0],8);
});

test('live preview, technical output and group qualification distinguish match status',async t=>{
  const f=await workspace(t);
  cli(['archive',f.schedule,f.archive,f.preview,f.second]);
  const board=cli(['group',f.archive,'a']);
  assert.deepEqual(board.coverage.ongoing,['creek-bay']);
  assert.deepEqual(board.coverage.final,['pine-creek']);
  assert.equal(board.rows.find((r:{team:string})=>r.team==='creek').played,1);
  const view=cli(['score-at',f.archive,'creek-bay','310']);
  assert.equal(view.phase,'interval');
  assert.deepEqual(view.score,[1,0]);
  assert.equal(cli(['qualify',f.archive,'a','1']).complete,false);
  const players=cli(['players',f.archive,'creek-bay']);
  assert.equal(players.players.find((r:{player:string})=>r.player==='creek-1').minutesOnSeconds,310);
  assert.equal(cli(['score-at',f.archive,'creek-bay','440'],1).reason,'invalid');
  assert.equal(cli(['group',f.archive,'unknown'],1).reason,'not-found');
});

test('timeline and rank comparison are usable after the last scheduled fixture closes',async t=>{
  const f=await workspace(t);
  cli(['archive',f.schedule,f.draft,f.preview,f.second]);
  cli(['archive',f.schedule,f.archive,f.first,f.second,f.third]);
  const changes=cli(['compare',f.draft,f.archive]);
  assert.equal(changes.sources.length,2);
  const qualifiers=cli(['qualify',f.archive,'a','1']);
  assert.equal(qualifiers.complete,true);
  assert.deepEqual(qualifiers.definite,['creek']);
  const timeline=cli(['timeline',f.archive,'creek-bay','7','9']);
  assert.deepEqual(timeline.entryScore,[1,0]);
  assert.deepEqual(timeline.exitScore,[2,1]);
  assert.equal(timeline.events.length,3);
  assert.equal(cli(['discipline',f.archive,'a']).records[0].player,'bay-2');
  assert.equal(cli(['lead',f.archive,'creek-bay']).totals.home,576);
  assert.equal(cli(['bench',f.archive,'creek']).fixtures[0].exchanges[0].sequence,5);
  assert.equal(cli(['team',f.archive,'creek']).fixtures.length,2);
});

test('editable log pack is byte stable and carries malformed inputs to the correct exit code',async t=>{
  const f=await workspace(t);
  const source=structuredClone(first);
  const body={...source,actions:source.actions.map(({sequence,...row})=>row)};
  await writeFile(f.draft,JSON.stringify(body));
  const created=cli(['pack',f.draft,f.edit]);
  assert.equal(created.bytes,packet().length);
  assert.deepEqual(await readFile(f.edit),packet());
  assert.equal(cli(['inspect',f.edit]).match,'creek-bay');
  await writeFile(f.draft,'{"parse": bad}');
  assert.equal(cli(['pack',f.draft,f.edit],1).reason,'invalid');
  assert.deepEqual(await readFile(f.edit),packet());
});

test('file helpers bound reads and finish or clean a staged replacement',async t=>{
  const f=await workspace(t);
  const initial=await boundedFile(f.first,packet().length);
  assert.deepEqual(initial,packet());
  await assert.rejects(boundedFile(f.first,initial.length-1),/exceeds its byte allowance/);
  await assert.rejects(boundedFile(f.folder,100),/regular file/);
  const directory=join(f.folder,'data-dir');
  await mkdir(directory);
  await assert.rejects(saveResult(directory,'new'));
  assert.ok((await readdir(f.folder)).every(name=>!name.endsWith('.tmp')));
  const archive=encodeArchive(league,[initial,packet(second)]);
  await saveResult(f.edit,archive);
  const verified=decodeArchive(await boundedFile(f.edit,archive.length));
  assert.equal(verified.packets.length,2);
  assert.equal(verified.fingerprint,archive.subarray(-32).toString('hex'));
});

test('official qualification names the round, verifies the decision and leaves the old board alone',async t=>{
  const f=await workspace(t);
  const rules=join(f.folder,'rules.json');
  const decision=join(f.folder,'decision.json');
  const material={title:'河湾正式晋级口径',version:2,
    groups:{a:{slots:1,criteria:['points','goal-difference','goals-for',
      'head-to-head-points','head-to-head-difference','head-to-head-for']}},
    applicableWhenFinal:['creek-bay','pine-creek','bay-pine']};
  const text=JSON.stringify(material,null,2);
  await writeFile(rules,text);
  await writeFile(join(f.folder,'rules-truncated.json'),text.slice(0,Math.floor(text.length*0.4)));
  // creek wins both of its meetings, so a complete group has an outright leader
  const win=(match:string,recorder:string,serial:number,side:'home'|'away'):Buffer=>packet({
    match,recorder,serial,actions:[
      {sequence:1,second:0,kind:'start'},
      {sequence:2,second:100,kind:'goal',side,actor:1,own:false},
      {sequence:3,second:300,kind:'half'},{sequence:4,second:300,kind:'resume'},
      {sequence:5,second:600,kind:'finish'}]});
  await writeFile(join(f.folder,'leader'),win('creek-bay','field-one',1,'home'));
  await writeFile(join(f.folder,'creek-away'),win('pine-creek','field-two',1,'away'));
  await writeFile(join(f.folder,'bay-over-pine'),win('bay-pine','field-one',2,'home'));
  cli(['archive',f.schedule,f.archive,join(f.folder,'leader'),join(f.folder,'creek-away')]);
  const before=cli(['qualify',f.archive,'a','1']);
  assert.equal(before.projected[0],'creek');
  assert.equal(cli(['qualify',f.archive,'a',join(f.folder,'rules-truncated.json'),decision],1).reason,'invalid');
  const official=cli(['qualify',f.archive,'a',rules,decision]);
  assert.equal(official.confirmed,false);
  assert.equal(official.rules.inForce,false);
  assert.deepEqual(official.projected,['creek']);
  assert.match(official.rules.reason,/not in force/);
  const stored=JSON.parse(await readFile(decision,'utf8'));
  assert.equal(typeof stored.decision,'string');
  assert.equal(cli(['check-qualification',f.archive,rules,decision]).matches,true);
  // the late bay-pine packet now completes the group for the official board...
  cli(['archive',f.schedule,join(f.folder,'later.archive'),
    join(f.folder,'leader'),join(f.folder,'creek-away'),join(f.folder,'bay-over-pine')]);
  const settled=cli(['qualify',join(f.folder,'later.archive'),'a',rules,
    join(f.folder,'later-decision.json')]);
  assert.equal(settled.confirmed,true);
  assert.deepEqual(settled.definite,['creek']);
  // ...but the decision saved from the earlier archive still repeats unchanged,
  // and the earlier publication has not been rewritten by the late packet.
  assert.equal(cli(['check-qualification',f.archive,rules,decision]).matches,true);
  assert.deepEqual(cli(['qualify',f.archive,'a','1']).projected,['creek']);
});

test('a wrong-fixture packet and a damaged rules file leave published boards intact',async t=>{
  const f=await workspace(t);
  const rules=join(f.folder,'rules.json');
  await writeFile(rules,JSON.stringify({title:'规则',version:1,
    groups:{a:{slots:1,criteria:['points','goal-difference','goals-for','head-to-head-points']}},
    applicableWhenFinal:['creek-bay','pine-creek','bay-pine']},null,2));
  cli(['archive',f.schedule,f.archive,f.preview,f.second]);
  const board=cli(['group',f.archive,'a']);
  const wrong=join(f.folder,'wrong');
  await writeFile(wrong,packet({...first,recorder:'field-two'}));
  assert.equal(cli(['archive',f.schedule,f.archive,wrong],1).reason,'rules');
  assert.deepEqual(cli(['group',f.archive,'a']).rows,board.rows);
  const truncated=join(f.folder,'short-rules');
  await writeFile(truncated,'{"title":"规则","version":1,"groups":{"a":{"slots":1,"criteria":[');
  assert.equal(cli(['qualify',f.archive,'a',truncated,join(f.folder,'out')],1).reason,'invalid');
});
