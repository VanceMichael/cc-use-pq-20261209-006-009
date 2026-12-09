import { digest, int, key, MatchError } from '../bundle/wire.js';
import type { League } from '../competition/register.js';
import type { Ranking } from '../competition/standings.js';
import { DEFAULT_CRITERIA, ruleFingerprint, type Criterion, type RuleMaterial } from '../competition/rules.js';
import type { LedgerReport } from './ledger.js';

const HEAD_TO_HEAD:Criterion[] = ['head-to-head-points','head-to-head-difference','head-to-head-for'];

export interface QualificationRequest {
  league: League;
  rules?: RuleMaterial | null;
  rulesLabel?: string;
}

type Pair = [number,number];

interface GroupMeeting {
  fixture: string;
  home: string;
  away: string;
  phase: string;
  score: Pair | null;
}

interface MiniRow {
  team: string;
  played: number;
  won: number;
  drawn: number;
  lost: number;
  for: number;
  against: number;
  difference: number;
  points: number;
}

interface MiniTable {
  teams: string[];
  closed: boolean;
  fixtures: { fixture: string; home: string; away: string; score: Pair }[];
  outstanding: { fixture: string; home: string; away: string; phase: string }[];
  rows: MiniRow[];
}

interface Block {
  teams: Ranking[];
  start: number;
  end: number;
  unresolved: boolean;
  at: Criterion | null;
}

interface View {
  confirmed: boolean;
  definite: string[];
  projected: string[];
  tied: string[];
  open: number;
  unresolved: boolean;
}

function isHeadToHead(value: Criterion): boolean {
  return HEAD_TO_HEAD.includes(value);
}

function points(own: number, opposing: number): number {
  return own === opposing ? 1 : own > opposing ? 3 : 0;
}

function emptyRow(team: string): MiniRow {
  return { team,played:0,won:0,drawn:0,lost:0,for:0,against:0,difference:0,points:0 };
}

function add(row: MiniRow, own: number, opposing: number): void {
  row.played += 1;
  row.won += Number(own > opposing);
  row.drawn += Number(own === opposing);
  row.lost += Number(own < opposing);
  row.for += own;
  row.against += opposing;
  row.difference = row.for - row.against;
  row.points += points(own,opposing);
}

function meeting(report: LedgerReport, fixture: { id:string; home:string; away:string }): GroupMeeting {
  const view = report.matches.find(match=>match.fixture===fixture.id);
  const phase = view?.phase ?? 'scheduled';
  return { fixture:fixture.id,home:fixture.home,away:fixture.away,phase,
    score: phase==='finished' && view ? [view.score[0],view.score[1]] : null };
}

function groupMeetings(league: League, report: LedgerReport, group: string): GroupMeeting[] {
  const identifiers = new Map(league.teams.map(team=>[team.id,team.group]));
  return league.fixtures.filter(fixture=>identifiers.get(fixture.home)===group)
    .map(fixture=>meeting(report,fixture));
}

function miniTable(teams: string[], meetings: GroupMeeting[]): MiniTable {
  const members = new Set(teams);
  const rows = new Map(teams.map(team=>[team,emptyRow(team)]));
  const fixtures: MiniTable['fixtures'] = [];
  const outstanding: MiniTable['outstanding'] = [];
  for (const item of meetings) {
    if (!members.has(item.home) || !members.has(item.away)) {
      continue;
    }
    if (item.score === null) {
      outstanding.push({ fixture:item.fixture,home:item.home,away:item.away,phase:item.phase });
      continue;
    }
    const [home,away] = item.score;
    add(rows.get(item.home)!,home,away);
    add(rows.get(item.away)!,away,home);
    fixtures.push({ fixture:item.fixture,home:item.home,away:item.away,score:[home,away] });
  }
  const table = [...rows.values()].sort((left,right)=>right.points-left.points ||
    right.difference-left.difference || right.for-left.for || left.team.localeCompare(right.team));
  return { teams:[...teams],closed:outstanding.length===0,fixtures,outstanding,rows:table };
}

function miniValue(table: MiniTable, team: string, criterion: Criterion): number {
  const row = table.rows.find(item=>item.team===team);
  if (!row) {
    throw new MatchError('conflict','head-to-head table is missing a tied team');
  }
  return criterion==='head-to-head-points' ? row.points :
    criterion==='head-to-head-difference' ? row.difference : row.for;
}

function baseValue(row: Ranking, criterion: Criterion): number {
  return criterion==='points' ? row.points :
    criterion==='goal-difference' ? row.difference : row.for;
}

function split(block: Block, criterion: Criterion, value: (row:Ranking)=>number): Block[] {
  const buckets: { key:number; rows:Ranking[] }[] = [];
  for (const row of block.teams) {
    const score = value(row);
    const bucket = buckets.find(item=>item.key===score);
    if (bucket) {
      bucket.rows.push(row);
    } else {
      buckets.push({ key:score,rows:[row] });
    }
  }
  buckets.sort((left,right)=>right.key-left.key);
  return buckets.map(bucket=>({ teams:bucket.rows,start:0,end:0,unresolved:false,at:criterion }));
}

function blocks(rows: Ranking[], criteria: Criterion[], tableFor:(teams:string[])=>MiniTable): Block[] {
  let current: Block[] = [{ teams:rows.slice(),start:0,end:rows.length-1,unresolved:false,at:null }];
  for (const criterion of criteria) {
    const next: Block[] = [];
    for (const block of current) {
      if (block.unresolved || block.teams.length===1) {
        next.push(block);
        continue;
      }
      if (isHeadToHead(criterion)) {
        const table = tableFor(block.teams.map(row=>row.team));
        if (!table.closed) {
          next.push({ ...block,unresolved:true,at:criterion });
          continue;
        }
        next.push(...split(block,criterion,row=>miniValue(table,row.team,criterion)));
        continue;
      }
      next.push(...split(block,criterion,row=>baseValue(row,criterion)));
    }
    current = next;
  }
  let cursor = 0;
  return current.map(block=>{
    const start = cursor;
    cursor += block.teams.length;
    return { ...block,start,end:cursor-1 };
  });
}

function bracket(rows: Ranking[], spans: Block[], count: number): View {
  if (count===0 || !rows.length) {
    return { confirmed:true,definite:[],projected:[],tied:[],open:0,unresolved:false };
  }
  const boundary = spans.find(span=>span.start<=count-1 && count-1<=span.end);
  if (!boundary || boundary.end===count-1) {
    const slice = rows.slice(0,Math.min(count,rows.length)).map(row=>row.team);
    return { confirmed:true,definite:slice,projected:slice,tied:[],open:0,unresolved:false };
  }
  const above = rows.slice(0,boundary.start).map(row=>row.team);
  return { confirmed:false,definite:[],projected:above,
    tied:boundary.teams.map(row=>row.team),open:count-boundary.start,unresolved:boundary.unresolved };
}

function equal(left:Ranking,right:Ranking):boolean {
  return left.points===right.points && left.difference===right.difference && left.for===right.for;
}

function legacyBracket(rows:Ranking[],count:number) {
  if (count===0 || !rows.length) {
    return { definite:[] as string[],tied:[] as string[],open:0 };
  }
  const edge=rows[count-1];
  if (!edge) {
    return { definite:rows.map(row=>row.team),tied:[] as string[],open:0 };
  }
  const first=rows.findIndex(row=>equal(row,edge));
  const tied=rows.filter(row=>equal(row,edge));
  if (first+tied.length<=count) {
    return { definite:rows.slice(0,count).map(row=>row.team),tied:[] as string[],open:0 };
  }
  return { definite:rows.slice(0,first).map(row=>row.team),
    tied:tied.map(row=>row.team),open:count-first };
}

function scope(report:LedgerReport,group:string) {
  const coverage=report.coverage.find(row=>row.group===group);
  if (!coverage) {
    throw new MatchError('not-found','qualification group was not scheduled');
  }
  return { coverage,rows:report.standings.filter(row=>row.group===group) };
}

/**
 * Pre-existing (old-rules) publication: overall points, difference and goals,
 * compared across the whole ranking. Head-to-head tables are never consulted.
 */
export function qualification(report:LedgerReport,groupValue:string,slotsValue:number) {
  const group=key(groupValue,'group');
  const { coverage,rows }=scope(report,group);
  const slots=int(slotsValue,'qualification slots',0,rows.length);
  const prospective=legacyBracket(rows,slots);
  return { group,slots,source:report.fingerprint,complete:coverage.allFinal,
    definite:coverage.allFinal ? prospective.definite : [],
    projected:coverage.allFinal ? [] : prospective.definite,
    tied:prospective.tied,open:prospective.open,pending:[...coverage.ongoing,...coverage.pending] };
}

function finalPhase(report:LedgerReport,fixture:string):boolean {
  return report.matches.find(match=>match.fixture===fixture)?.phase==='finished';
}

/**
 * Official criteria: split on the declared steps, using a closed intra-block
 * head-to-head mini-table where a step requires it. A confirmation is issued
 * only when the criteria are in force, the group is complete and the
 * qualification boundary is separated without an unresolved mini-table.
 */
export function qualify(report:LedgerReport,groupValue:string,slotsValue:number|undefined,request:QualificationRequest) {
  const group=key(groupValue,'group');
  const { coverage,rows }=scope(report,group);
  const { league,rules }=request;
  const groupRule=rules?.groups[group];
  if (rules && !groupRule) {
    throw new MatchError('not-found',`rules material does not cover group ${group}`);
  }
  if (slotsValue===undefined && !groupRule) {
    throw new MatchError('invalid','no qualification slot count is available from the rules material');
  }
  const requested=slotsValue===undefined ? groupRule!.slots : int(slotsValue,'qualification slots',0,64);
  const slots=int(groupRule?.slots ?? requested,'qualification slots',0,64);
  if (slots>rows.length) {
    throw new MatchError('invalid',`qualification slots exceed the ${rows.length} registered teams`);
  }
  const criteria=(groupRule?.criteria ?? DEFAULT_CRITERIA) as Criterion[];
  const scheduled=new Set(league.fixtures.map(fixture=>fixture.id));
  if (rules) {
    for (const fixture of rules.applicableWhenFinal) {
      if (!scheduled.has(fixture)) {
        throw new MatchError('rules',`rules material waits on fixture ${fixture}, which is not scheduled`);
      }
    }
    for (const covered of Object.keys(rules.groups)) {
      if (!report.coverage.some(row=>row.group===covered)) {
        throw new MatchError('rules',`rules material covers group ${covered}, which is not scheduled`);
      }
    }
  }
  const meetings=groupMeetings(league,report,group);
  const tables=new Map<string,MiniTable>();
  const tableFor=(teams:string[])=>{
    const id=[...teams].sort().join('|');
    const found=tables.get(id);
    if (found) {
      return found;
    }
    const table=miniTable([...teams].sort(),meetings);
    tables.set(id,table);
    return table;
  };
  const spans=blocks(rows,criteria,tableFor);
  const view=bracket(rows,spans,slots);
  const applicable= rules ? rules.applicableWhenFinal.every(fixture=>finalPhase(report,fixture)) : false;
  const complete=coverage.allFinal;
  const boundaryOpen=view.tied.length>0 || view.unresolved;
  const confirmed=applicable && complete && !boundaryOpen;
  const usedTables=[...tables.values()].filter(table=>table.teams.length>1)
    .map(table=>({ teams:table.teams,closed:table.closed,fixtures:table.fixtures,
      outstanding:table.outstanding,rows:table.rows }));
  const reason = !rules ? 'no valid rules material: official criteria cannot be applied'
    : !applicable ? 'criteria not in force until every listed fixture is final'
      : !complete ? 'not every scheduled fixture in the group is final'
        : boundaryOpen ? (view.unresolved
          ? 'the qualification boundary rests on an intra-group table that is not closed'
          : 'the qualification boundary remains tied with no evidence to separate it')
          : 'criteria in force, group complete and boundary separated';
  const payload = {
    group,slots,requestedSlots:requested,source:report.fingerprint,complete,
    rules:rules ? { source:ruleFingerprint(rules),label:request.rulesLabel ?? null,title:rules.title,
      version:rules.version,declaredSlots:groupRule?.slots ?? null,applicable,inForce:applicable,
      effectiveWhenFinal:rules.applicableWhenFinal,reason } :
      { source:null,label:request.rulesLabel ?? null,title:null,version:null,declaredSlots:null,
        applicable:false,inForce:false,effectiveWhenFinal:[],reason },
    criteria,
    confirmed,
    definite:confirmed ? view.definite : [],
    projected:confirmed ? [] : view.projected,
    tied:view.tied,open:view.open,openMiniTable:view.unresolved,
    pending:[...coverage.ongoing,...coverage.pending],
    basis:{ meetings,headToHead:usedTables },
  };
  return { ...payload, decision:digest(JSON.stringify(canonical(payload))).toString('hex') };
}

function canonical(value:unknown):unknown {
  if (Array.isArray(value)) {
    return value.map(item=>canonical(item));
  }
  if (value && typeof value==='object') {
    const record=value as Record<string,unknown>;
    return Object.fromEntries(Object.keys(record).sort().map(field=>[field,canonical(record[field])]));
  }
  return value;
}

export function verifyDecision(saved:unknown,report:LedgerReport,group:string,request:QualificationRequest) {
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
    throw new MatchError('invalid','saved decision must be an object');
  }
  const record = saved as Record<string,unknown>;
  const { decision,...savedPayload } = record;
  const slots = typeof savedPayload.slots==='number' ? savedPayload.slots : undefined;
  const savedSource = savedPayload.source;
  const recomputed = qualify(report,group,slots,request);
  const { decision:ignored, ...expected } = recomputed;
  const sameInputs = savedSource===report.fingerprint;
  if (!sameInputs) {
    return { matches:false,expected:ignored,actual:typeof decision==='string' ? decision : null,
      payloadMatches:false,sourceChanged:true };
  }
  const expectedDigest = digest(JSON.stringify(canonical(expected))).toString('hex');
  const actual = typeof decision==='string' ? decision : null;
  const payloadMatches = JSON.stringify(canonical(savedPayload))===JSON.stringify(canonical(expected));
  return { matches:actual===expectedDigest && payloadMatches,expected:expectedDigest,actual,
    payloadMatches,sourceChanged:false };
}
