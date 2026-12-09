import assert from 'node:assert/strict';
import { test } from 'node:test';
import { league, packet } from '../examples/sample.js';
import type { Fixture, League, Team } from '../src/competition/register.js';
import { readRules, parseRules } from '../src/competition/rules.js';
import type { MatchBundle } from '../src/bundle/match.js';
import { audit } from '../src/desk/ledger.js';
import { qualification, qualify, verifyDecision } from '../src/desk/qualification.js';

const zero=(match:string,recorder:string,serial:number,extra:MatchBundle['actions']=[]):MatchBundle=>({
  match,recorder,serial,actions:[
    {sequence:1,second:0,kind:'start'},
    ...extra.map((action,index)=>({...action,sequence:index+2})),
    {sequence:extra.length+2,second:300,kind:'half'},
    {sequence:extra.length+3,second:300,kind:'resume'},
    {sequence:extra.length+4,second:600,kind:'finish'},
  ],
});
const goal=(second:number,side:'home'|'away',actor:number):MatchBundle['actions'][number]=>
  ({sequence:0,second,kind:'goal',side,actor,own:false});

function team(id:string):Team {
  return {id,group:'a',name:id,sheet:[1,2,3].map(jersey=>({
    id:`${id}-${jersey}`,jersey,name:`${id} ${jersey}`,eligible:true,
  }))};
}
function fixture(id:string,home:string,away:string,recorder:string):Fixture {
  return {id,home,away,recorder,half:300,maximum:750,substitutions:2,selections:[[1,2,3],[1,2,3]]};
}
// Four-team round robin where A and B finish identical on points, difference
// and goals-for (6 / +2 / 3) and the head-to-head meeting decides A above B.
const four:League={
  title:'四队合成组',
  teams:[team('alpha'),team('bravo'),team('charlie'),team('delta')],
  fixtures:[
    fixture('a-b','alpha','bravo','r-ab'),
    fixture('c-a','charlie','alpha','r-ca'),
    fixture('a-d','alpha','delta','r-ad'),
    fixture('b-c','bravo','charlie','r-bc'),
    fixture('b-d','bravo','delta','r-bd'),
    fixture('d-c','delta','charlie','r-dc'),
  ],
};
const fourPackets:MatchBundle[]=[
  zero('a-b','r-ab',1,[goal(100,'home',1)]),        // alpha 1-0 bravo
  zero('c-a','r-ca',1,[goal(100,'home',1)]),        // charlie 1-0 alpha
  zero('a-d','r-ad',1,[goal(50,'home',1)]),         // alpha 1-0 delta
  zero('b-c','r-bc',1,[goal(50,'home',1)]),         // bravo 1-0 charlie
  zero('b-d','r-bd',1,[goal(70,'home',1)]),         // bravo 1-0 delta
  zero('d-c','r-dc',1,[goal(80,'home',1)]),         // delta 1-0 charlie
];
// alpha and bravo finish level on 6 points, +1 difference and 2 goals for;
// their single meeting (alpha 1-0 bravo) is the only evidence that separates them.

function rulesFor(criteria:string[],applicableWhenFinal:string[]){
  return parseRules({title:'正式口径',version:1,groups:{a:{slots:1,criteria}},applicableWhenFinal});
}
const h2h=['points','goal-difference','goals-for',
  'head-to-head-points','head-to-head-difference','head-to-head-for'] as const;

test('rules material is validated, including truncated openings that cannot stand in',()=>{
  const text=JSON.stringify({title:'r',version:2,groups:{a:{slots:1,criteria:['points']}},applicableWhenFinal:[]},null,2);
  const material=readRules(Buffer.from(text));
  assert.equal(material.version,2);
  assert.deepEqual(material.groups.a.criteria,['points']);
  for(let cut=1;cut<text.length;cut+=7){
    const bytes=Buffer.from(text.slice(0,cut));
    assert.throws(()=>readRules(bytes),(error:unknown)=>
      error instanceof Error && /truncated/.test(error.message),`cut ${cut}`);
  }
  assert.throws(()=>readRules(Buffer.from('{"title":"r","version":2,"groups":{}}')),/must cover|not JSON/);
  assert.throws(()=>parseRules({title:'r',version:0,groups:{a:{slots:1,criteria:['points']}},applicableWhenFinal:[]}),
    /version/);
  assert.throws(()=>parseRules({title:'r',version:1,
    groups:{a:{slots:1,criteria:['points','points']}},applicableWhenFinal:[]}),/repeat/);
  assert.throws(()=>parseRules({title:'r',version:1,
    groups:{a:{slots:1,criteria:['discipline']}},applicableWhenFinal:[]}),/unsupported/);
});

test('the old publication ignores head-to-head and only projects while incomplete',()=>{
  const partial=audit(league,[packet(zero('creek-bay','field-one',1)),packet(zero('pine-creek','field-two',1))]);
  const board=qualification(partial,'a',1);
  assert.equal(board.complete,false);
  assert.deepEqual(board.definite,[]);
  assert.deepEqual(board.projected,['creek']);
  assert.deepEqual(board.pending,['bay-pine']);
  // all three meetings level: old rules leave the boundary tied, no name break
  const final=audit(league,[packet(zero('creek-bay','field-one',1)),
    packet(zero('pine-creek','field-two',1)),packet(zero('bay-pine','field-one',2))]);
  const closed=qualification(final,'a',1);
  assert.equal(closed.complete,true);
  assert.deepEqual(closed.definite,[]);
  assert.deepEqual(closed.tied,['bay','creek','pine']);
});

test('two of three meetings do not close the three-team mini-table',()=>{
  const partial=audit(league,[packet(zero('creek-bay','field-one',1)),
    packet(zero('pine-creek','field-two',1))]);
  const rules=rulesFor([...h2h],['creek-bay','pine-creek','bay-pine']);
  const decision=qualify(partial,'a',undefined,{league,rules,rulesLabel:'rules.json'});
  assert.equal(decision.confirmed,false);
  assert.equal(decision.complete,false);
  assert.equal(decision.rules?.inForce,false);
  // creek is clear on points; the level pair bay/pine needs a mini-table that
  // their scheduled meeting has not yet closed.
  assert.deepEqual(decision.basis.meetings.map(row=>row.fixture),
    ['creek-bay','pine-creek','bay-pine']);
  const table=decision.basis.headToHead.find(item=>item.teams.includes('pine'))!;
  assert.deepEqual(table.teams,['bay','pine']);
  assert.equal(table.closed,false);
  assert.deepEqual(table.outstanding.map(row=>row.fixture),['bay-pine']);
  assert.deepEqual(table.rows.map(row=>[row.team,row.played]),[['bay',0],['pine',0]]);
  assert.deepEqual(decision.projected,['creek']);
  assert.deepEqual(decision.definite,[]);
});

test('official head-to-head separates a two-team tie once the mini-table closes',()=>{
  const report=audit(four,fourPackets.map(bundle=>packet(bundle)));
  const rules=rulesFor([...h2h],four.fixtures.map(row=>row.id));
  const above=qualify(report,'a',undefined,{league:four,rules});
  assert.equal(above.confirmed,true);
  assert.deepEqual(above.definite,['alpha']);
  const table=above.basis.headToHead.find(item=>item.teams.includes('bravo'))!;
  assert.deepEqual(table.teams,['alpha','bravo']);
  assert.equal(table.closed,true);
  assert.deepEqual(table.fixtures.map(row=>row.fixture),['a-b']);
  assert.deepEqual(table.fixtures[0].score,[1,0]);
  const overall=rulesFor(['points','goal-difference','goals-for'],four.fixtures.map(row=>row.id));
  const blind=qualify(report,'a',undefined,{league:four,rules:overall});
  assert.equal(blind.confirmed,false);
  assert.deepEqual(blind.tied,['alpha','bravo']);
  assert.equal(blind.open,1);
});

test('an inactive decision is withheld even when the reading looks complete',()=>{
  const report=audit(league,[packet(zero('creek-bay','field-one',1)),
    packet(zero('pine-creek','field-two',1)),packet(zero('bay-pine','field-one',2))]);
  const waiting=rulesFor([...h2h],['creek-bay','pine-creek','bay-pine','a-b']);
  assert.throws(()=>qualify(report,'a',undefined,{league,rules:waiting}),/not scheduled/);
  // the rule names a fixture that is still scheduled, so it is not yet in force
  const staged=rulesFor([...h2h],['creek-bay','pine-creek','bay-pine']);
  const pending=audit(league,[packet(zero('creek-bay','field-one',1)),packet(zero('pine-creek','field-two',1))]);
  const decision=qualify(pending,'a',undefined,{league,rules:staged});
  assert.equal(decision.rules?.applicable,false);
  assert.equal(decision.confirmed,false);
  assert.deepEqual(decision.projected,['creek']);
  // once the late fixture arrives, the same rules become applicable
  const settled=qualify(report,'a',undefined,{league,rules:staged});
  assert.equal(settled.rules?.applicable,true);
  assert.equal(settled.complete,true);
});

test('three-way dead heat is left tied and never broken by the team name',()=>{
  const level=(match:string,recorder:string,serial:number)=>packet(zero(match,recorder,serial));
  const report=audit(league,[level('creek-bay','field-one',1),level('pine-creek','field-two',1),
    level('bay-pine','field-one',2)]);
  const rules=rulesFor([...h2h],['creek-bay','pine-creek','bay-pine']);
  const decision=qualify(report,'a',undefined,{league,rules});
  assert.equal(decision.confirmed,false);
  assert.deepEqual(decision.definite,[]);
  assert.deepEqual(decision.tied,['bay','creek','pine']);
  assert.equal(decision.open,1);
  const table=decision.basis.headToHead.find(item=>item.teams.length===3)!;
  assert.equal(table.closed,true);
  assert.equal(table.fixtures.length,3);
  assert.deepEqual(table.fixtures.map(row=>row.fixture),['creek-bay','pine-creek','bay-pine']);
});

test('a saved decision replays from its own inputs and reports a changed source',()=>{
  const round1=audit(league,[packet(zero('creek-bay','field-one',1)),packet(zero('pine-creek','field-two',1))]);
  const round2=audit(league,[packet(zero('creek-bay','field-one',1)),
    packet(zero('pine-creek','field-two',1)),packet(zero('bay-pine','field-one',2))]);
  const rules=rulesFor([...h2h],['creek-bay','pine-creek']);
  const request={league,rules,rulesLabel:'rules.json'};
  const saved=qualify(round1,'a',undefined,request);
  assert.equal(verifyDecision(saved,round1,'a',request).matches,true);
  assert.equal(verifyDecision(saved,round2,'a',request).sourceChanged,true);
  const tampered={...saved,projected:['bay']};
  const replayed=verifyDecision(tampered,round1,'a',request);
  assert.equal(replayed.matches,false);
  assert.equal(replayed.sourceChanged,false);
  assert.throws(()=>verifyDecision([] as unknown,round1,'a',request),/object/);
});
