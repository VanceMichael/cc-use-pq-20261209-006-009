import { digest, int, key, MatchError, name, utf8 } from '../bundle/wire.js';
import { list, object } from './register.js';

export const CRITERIA = [
  'points','goal-difference','goals-for',
  'head-to-head-points','head-to-head-difference','head-to-head-for',
] as const;

export type Criterion = typeof CRITERIA[number];

export interface GroupRule {
  slots: number;
  criteria: Criterion[];
}

export interface RuleMaterial {
  title: string;
  version: number;
  groups: Record<string,GroupRule>;
  applicableWhenFinal: string[];
}

export const DEFAULT_CRITERIA:Criterion[] = ['points','goal-difference','goals-for'];

function criterion(value:unknown,label:string):Criterion {
  if (typeof value !== 'string' || !(CRITERIA as readonly string[]).includes(value)) {
    throw new MatchError('invalid',`${label} names an unsupported qualification criterion`);
  }
  return value as Criterion;
}

function groupRule(value:unknown):GroupRule {
  const data=object(value,'rule for group');
  const raw=list(data.criteria,'qualification criteria',1,CRITERIA.length)
    .map(value=>criterion(value,'qualification criterion'));
  if (new Set(raw).size !== raw.length) {
    throw new MatchError('invalid','qualification criteria repeat the same step');
  }
  return {slots:int(data.slots,'qualification slots',0,64),criteria:raw};
}

export function parseRules(value:unknown):RuleMaterial {
  const data=object(value,'rules material');
  const rawGroups=object(data.groups,'rules groups');
  const names=Object.keys(rawGroups);
  if (names.length < 1 || names.length > 64) {
    throw new MatchError('invalid','rules material must cover between 1 and 64 groups');
  }
  const groups:Record<string,GroupRule>={};
  for (const label of [...names].sort()) {
    groups[key(label,'rule group')]=groupRule(rawGroups[label]);
  }
  const applicable= list(data.applicableWhenFinal,'rules applicability fixtures',0,512)
    .map(value=>key(value,'rules applicability fixture'));
  if (new Set(applicable).size !== applicable.length) {
    throw new MatchError('invalid','rules applicability repeats a fixture');
  }
  return {
    title:name(data.title,'rules title',140),
    version:int(data.version,'rules version',1,999),
    groups,
    applicableWhenFinal:applicable,
  };
}

/**
 * Decide whether the bytes are a strict prefix of some JSON value. A material
 * that stops inside a string, or with `{`/`[` left open, was readable at the
 * start but lost its later sections; that is different from text that is
 * closed yet structurally invalid.
 */
function truncatedPrefix(text:string): boolean {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let sawValue = false;
  for (const character of text) {
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === '"') {
        inString = false;
      }
      continue;
    }
    if (character === '"') {
      inString = true;
      sawValue = true;
    } else if (character === '{' || character === '[') {
      depth += 1;
      sawValue = true;
    } else if (character === '}' || character === ']') {
      depth -= 1;
      if (depth < 0) {
        return false;
      }
    } else if (!/\s/.test(character)) {
      sawValue = true;
    }
  }
  return !sawValue || inString || depth > 0;
}

export function readRules(bytes:Buffer):RuleMaterial {
  const text=utf8(bytes,'rules material');
  let value:unknown;
  try {
    value=JSON.parse(text);
  } catch (error) {
    if (truncatedPrefix(text)) {
      const line=text.split('\n').length;
      throw new MatchError('invalid',
        `rules material is truncated after ${bytes.length} bytes (line ${line} is unfinished): ` +
        'a readable opening cannot stand in for missing later sections',bytes.length);
    }
    throw new MatchError('invalid','rules material is not JSON');
  }
  return parseRules(value);
}

export function ruleFingerprint(material:RuleMaterial):string {
  return digest(JSON.stringify(material)).toString('hex');
}
