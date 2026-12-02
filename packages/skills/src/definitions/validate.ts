// SPDX-License-Identifier: MIT
/**
 * Checking a definition before it is stored or published, and generating a skill's output contract.
 *
 * Problems come in three strengths. A malformed spec (a wrong type, an unknown choice, a bad key) cannot be saved at
 * all. An incomplete one (no instructions yet, no outputs yet) can be saved as a draft, which is how a person or
 * an assistant builds a definition up a step at a time, but cannot be published. A warning is shown and stops nothing.
 */
import {
  AGENT_MODES,
  AUTONOMY_LEVELS,
  DEFINITION_KINDS,
  ROUTING_POLICIES,
  SKILL_KINDS,
  SKILL_OUTPUT_TYPES,
  TOOL_PERMISSIONS,
  VIOLATION_ACTIONS,
  type AgentSpec,
  type DefinitionKind,
  type DefinitionProblem,
  type JsonSchemaObject,
  type PromptBinding,
  type SkillOutput,
  type SkillSpec,
} from './types.js';

/** Definition keys: lower case, starting with a letter; dots, dashes and underscores allowed; at most 64 long. */
export const DEFINITION_KEY_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
/** Tool and field names a definition may name. */
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/;
const FIELD_PATH_RE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const MAX_TEXT = 20_000;

/** Whether `key` is a valid definition key. */
export function isDefinitionKey(key: unknown): key is string {
  return typeof key === 'string' && DEFINITION_KEY_RE.test(key);
}

/** Whether `kind` is `agent` or `skill`. */
export function isDefinitionKind(kind: unknown): kind is DefinitionKind {
  return typeof kind === 'string' && (DEFINITION_KINDS as readonly string[]).includes(kind);
}

class Problems {
  readonly list: DefinitionProblem[] = [];
  save(path: string, message: string): void {
    this.list.push({ path, message, blocks: 'save' });
  }
  publish(path: string, message: string): void {
    this.list.push({ path, message, blocks: 'publish' });
  }
  warn(path: string, message: string): void {
    this.list.push({ path, message, blocks: 'warning' });
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const oneOf = (list: readonly string[]) => (v: unknown): boolean => typeof v === 'string' && list.includes(v);

function text(p: Problems, path: string, v: unknown, opts: { required?: 'save' | 'publish'; max?: number } = {}): void {
  if (v === undefined || v === null || v === '') {
    if (opts.required === 'save') p.save(path, 'is required.');
    else if (opts.required === 'publish') p.publish(path, 'must be filled in before publishing.');
    return;
  }
  if (typeof v !== 'string') return p.save(path, 'must be text.');
  if (v.length > (opts.max ?? MAX_TEXT)) p.save(path, `is longer than ${opts.max ?? MAX_TEXT} characters.`);
}

function choice(p: Problems, path: string, v: unknown, list: readonly string[]): void {
  if (v === undefined) return;
  if (!oneOf(list)(v)) p.save(path, `must be one of ${list.join(', ')}.`);
}

function names(p: Problems, path: string, v: unknown, re: RegExp, what: string): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) {
    p.save(path, 'must be a list.');
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  v.forEach((item, i) => {
    if (typeof item !== 'string' || !re.test(item)) return p.save(`${path}/${i}`, `is not a valid ${what}.`);
    if (seen.has(item)) p.warn(`${path}/${i}`, `${item} is listed twice.`);
    seen.add(item);
    out.push(item);
  });
  return out;
}

function fraction(p: Problems, path: string, v: unknown): void {
  if (v === undefined) return;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) p.save(path, 'must be a number from 0 to 1.');
}

function model(p: Problems, path: string, v: unknown): void {
  if (v === undefined) return;
  if (!isObj(v)) return p.save(path, 'must be an object.');
  choice(p, `${path}/routing`, v['routing'], ROUTING_POLICIES);
  if (v['tier'] !== undefined && typeof v['tier'] !== 'string') p.save(`${path}/tier`, 'must be text.');
  const t = v['temperature'];
  if (t !== undefined && (typeof t !== 'number' || t < 0 || t > 2)) p.save(`${path}/temperature`, 'must be a number from 0 to 2.');
  const m = v['maxTokens'];
  if (m !== undefined && (typeof m !== 'number' || !Number.isInteger(m) || m < 1)) p.save(`${path}/maxTokens`, 'must be a whole number above 0.');
  choice(p, `${path}/outputMode`, v['outputMode'], ['json', 'text']);
  for (const k of Object.keys(v)) {
    if (/model(_?id)?$/i.test(k) || k === 'provider') p.save(`${path}/${k}`, 'a definition names a routing policy or tier, never a model id.');
  }
}

/** Check the shape of a prompt binding (not whether the prompt exists: see `checkPromptBinding`). */
export function validatePromptBinding(binding: unknown, path = '/prompt'): DefinitionProblem[] {
  const p = new Problems();
  promptBinding(p, path, binding);
  return p.list;
}

function promptBinding(p: Problems, path: string, v: unknown): void {
  if (v === undefined) return;
  if (!isObj(v)) return p.save(path, 'must be an object with a prompt key.');
  const b = v as Partial<PromptBinding> & Record<string, unknown>;
  if (typeof b.prompt !== 'string' || !DEFINITION_KEY_RE.test(b.prompt)) p.save(`${path}/prompt`, 'must be a prompt key.');
  if (b.version !== undefined && (typeof b.version !== 'string' || b.version.trim() === '')) p.save(`${path}/version`, 'must be a version, as text.');
  if (b.variables === undefined) return;
  if (!isObj(b.variables)) return p.save(`${path}/variables`, 'must be an object.');
  for (const [name, value] of Object.entries(b.variables as Record<string, unknown>)) {
    const vp = `${path}/variables/${name}`;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) p.save(vp, 'is not a valid variable name.');
    if (!isObj(value)) {
      p.save(vp, 'must say where the value comes from.');
      continue;
    }
    if (value['from'] === 'input') {
      if (typeof value['path'] !== 'string' || !FIELD_PATH_RE.test(value['path'])) p.save(`${vp}/path`, 'must be a field path.');
    } else if (value['from'] === 'context') {
      if (typeof value['key'] !== 'string' || value['key'] === '') p.save(`${vp}/key`, 'must name a context value.');
    } else if ('value' in value) {
      const x = value['value'];
      if (typeof x !== 'string' && typeof x !== 'number' && typeof x !== 'boolean') p.save(`${vp}/value`, 'must be text, a number or true/false.');
    } else {
      p.save(vp, 'must be { from: "input", path }, { from: "context", key } or { value }.');
    }
  }
}

function common(p: Problems, spec: Record<string, unknown>): void {
  text(p, '/name', spec['name'], { required: 'save', max: 200 });
  text(p, '/description', spec['description'], { required: 'publish', max: 4000 });
  if (typeof spec['description'] === 'string' && spec['description'].length > 0 && spec['description'].length < 20) {
    p.warn('/description', 'is very short: a model chooses by this sentence, so say what it does and when.');
  }
  text(p, '/instructions', spec['instructions']);
  model(p, '/model', spec['model']);
  promptBinding(p, '/prompt', spec['prompt']);
  names(p, '/tags', spec['tags'], /^.{1,64}$/, 'tag');
}

/** Check a skill spec. */
export function validateSkillSpec(spec: unknown): DefinitionProblem[] {
  const p = new Problems();
  if (!isObj(spec)) {
    p.save('/', 'must be an object.');
    return p.list;
  }
  common(p, spec);
  if (spec['kind'] === undefined) p.save('/kind', 'is required.');
  else choice(p, '/kind', spec['kind'], SKILL_KINDS);
  if (spec['table'] !== undefined && (typeof spec['table'] !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(spec['table']))) p.save('/table', 'must be a table name.');
  names(p, '/inputs', spec['inputs'], FIELD_PATH_RE, 'field path');
  names(p, '/tools', spec['tools'], NAME_RE, 'tool name');
  choice(p, '/onViolation', spec['onViolation'], VIOLATION_ACTIONS);
  text(p, '/whenToUse', spec['whenToUse']);
  text(p, '/whenNotToUse', spec['whenNotToUse']);

  const outputs = spec['outputs'];
  if (outputs !== undefined && !Array.isArray(outputs)) p.save('/outputs', 'must be a list.');
  const outList = Array.isArray(outputs) ? outputs : [];
  const fields = new Set<string>();
  outList.forEach((o, i) => {
    const op = `/outputs/${i}`;
    if (!isObj(o)) return p.save(op, 'must be an object with a field.');
    if (typeof o['field'] !== 'string' || !FIELD_PATH_RE.test(o['field'])) p.save(`${op}/field`, 'must be a field name.');
    else if (fields.has(o['field'])) p.save(`${op}/field`, `${o['field']} is an output twice.`);
    else fields.add(o['field']);
    choice(p, `${op}/type`, o['type'], SKILL_OUTPUT_TYPES);
    fraction(p, `${op}/minConfidence`, o['minConfidence']);
    if (o['type'] === 'choice' && (!Array.isArray(o['choices']) || o['choices'].length === 0)) p.save(`${op}/choices`, 'a choice output needs its choices.');
    if (o['choices'] !== undefined) names(p, `${op}/choices`, o['choices'], /^.{1,200}$/, 'choice');
    if (o['enabled'] !== undefined && typeof o['enabled'] !== 'boolean') p.save(`${op}/enabled`, 'must be true or false.');
  });
  const enabledOutputs = outList.filter((o) => isObj(o) && o['enabled'] !== false).length;
  if (spec['outputContract'] === undefined && enabledOutputs === 0) p.publish('/outputs', 'a skill needs at least one output (or an output contract) before publishing.');
  if (spec['outputContract'] !== undefined && (!isObj(spec['outputContract']) || spec['outputContract']['type'] !== 'object')) {
    p.save('/outputContract', 'must be a JSON schema of type object.');
  }
  if (!spec['instructions'] && !spec['prompt']) p.publish('/instructions', 'write instructions or link a prompt before publishing.');

  for (const [listKey, what] of [['examples', 'example'], ['tests', 'test']] as const) {
    const list = spec[listKey];
    if (list === undefined) continue;
    if (!Array.isArray(list)) {
      p.save(`/${listKey}`, 'must be a list.');
      continue;
    }
    const keys = new Set<string>();
    list.forEach((item, i) => {
      const ip = `/${listKey}/${i}`;
      if (!isObj(item)) return p.save(ip, `each ${what} must be an object.`);
      if (item['input'] === undefined) p.save(`${ip}/input`, 'is required.');
      if (item['expected'] === undefined) p.save(`${ip}/expected`, 'is required.');
      if (listKey === 'tests') {
        if (typeof item['key'] !== 'string' || item['key'] === '') p.save(`${ip}/key`, 'is required.');
        else if (keys.has(item['key'])) p.save(`${ip}/key`, `${item['key']} is used twice.`);
        else keys.add(item['key']);
        if (!isObj(item['expected'])) p.save(`${ip}/expected`, 'must be an object of output values.');
      }
    });
  }
  return p.list;
}

/** Check an agent spec. */
export function validateAgentSpec(spec: unknown): DefinitionProblem[] {
  const p = new Problems();
  if (!isObj(spec)) {
    p.save('/', 'must be an object.');
    return p.list;
  }
  common(p, spec);
  if (spec['mode'] === undefined) p.save('/mode', 'is required.');
  else choice(p, '/mode', spec['mode'], AGENT_MODES);
  if (!spec['instructions'] && !spec['prompt']) p.publish('/instructions', 'write instructions or link a prompt before publishing.');

  const skills = spec['skills'];
  if (skills !== undefined && !Array.isArray(skills)) p.save('/skills', 'must be a list.');
  const seen = new Set<string>();
  (Array.isArray(skills) ? skills : []).forEach((s, i) => {
    const sp = `/skills/${i}`;
    if (!isObj(s)) return p.save(sp, 'must be an object with a skill key.');
    if (!isDefinitionKey(s['skill'])) p.save(`${sp}/skill`, 'must be a skill key.');
    else if (seen.has(s['skill'])) p.save(`${sp}/skill`, `${s['skill']} is listed twice.`);
    else seen.add(s['skill']);
    const pin = s['versionPin'];
    if (pin !== undefined && (typeof pin !== 'number' || !Number.isInteger(pin) || pin < 1)) p.save(`${sp}/versionPin`, 'must be a version number.');
    if (s['order'] !== undefined && (typeof s['order'] !== 'number' || !Number.isFinite(s['order']))) p.save(`${sp}/order`, 'must be a number.');
    if (s['enabled'] !== undefined && typeof s['enabled'] !== 'boolean') p.save(`${sp}/enabled`, 'must be true or false.');
  });

  const tools = spec['tools'];
  if (tools !== undefined && !Array.isArray(tools)) p.save('/tools', 'must be a list.');
  (Array.isArray(tools) ? tools : []).forEach((t, i) => {
    const tp = `/tools/${i}`;
    if (!isObj(t)) return p.save(tp, 'must be an object with a tool and a permission.');
    if (typeof t['tool'] !== 'string' || !NAME_RE.test(t['tool'])) p.save(`${tp}/tool`, 'must be a tool name.');
    if (t['permission'] === undefined) p.save(`${tp}/permission`, 'is required (read, propose or act).');
    else choice(p, `${tp}/permission`, t['permission'], TOOL_PERMISSIONS);
  });

  const workers = names(p, '/workers', spec['workers'], DEFINITION_KEY_RE, 'agent key');
  if (workers.length > 0 && spec['mode'] !== 'supervisor') p.save('/workers', 'only a supervisor delegates to workers.');
  names(p, '/triggers', spec['triggers'], /^.{1,128}$/, 'trigger');
  names(p, '/channels', spec['channels'], /^.{1,64}$/, 'channel');
  names(p, '/memory', spec['memory'], /^.{1,64}$/, 'memory kind');
  if (spec['runAs'] !== undefined && typeof spec['runAs'] !== 'string') p.save('/runAs', 'must be an identity id.');

  const autonomy = spec['autonomy'];
  if (autonomy !== undefined) {
    if (!isObj(autonomy)) p.save('/autonomy', 'must be an object.');
    else {
      choice(p, '/autonomy/default', autonomy['default'], AUTONOMY_LEVELS);
      fraction(p, '/autonomy/minConfidence', autonomy['minConfidence']);
      const acts = autonomy['actions'];
      if (acts !== undefined) {
        if (!isObj(acts)) p.save('/autonomy/actions', 'must be an object of action to level.');
        else for (const [a, lvl] of Object.entries(acts)) choice(p, `/autonomy/actions/${a}`, lvl, AUTONOMY_LEVELS);
      }
    }
  }
  const budget = spec['budget'];
  if (budget !== undefined) {
    if (!isObj(budget)) p.save('/budget', 'must be an object.');
    else {
      for (const k of ['monthly', 'perRun'] as const) {
        const v = budget[k];
        if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v < 0)) p.save(`/budget/${k}`, 'must be an amount of 0 or more.');
      }
      const ms = budget['maxSteps'];
      if (ms !== undefined && (typeof ms !== 'number' || !Number.isInteger(ms) || ms < 1 || ms > 200)) p.save('/budget/maxSteps', 'must be a whole number from 1 to 200.');
      if (budget['currency'] !== undefined && (typeof budget['currency'] !== 'string' || !/^[A-Z]{3}$/.test(budget['currency']))) p.save('/budget/currency', 'must be a three-letter currency code.');
    }
  }
  const guardrails = spec['guardrails'];
  if (guardrails !== undefined) {
    if (!isObj(guardrails)) p.save('/guardrails', 'must be an object.');
    else
      for (const [g, v] of Object.entries(guardrails)) {
        if (!isObj(v) || typeof v['enabled'] !== 'boolean') p.save(`/guardrails/${g}`, 'must say whether it is on (enabled: true or false).');
        else if (v['threshold'] !== undefined) fraction(p, `/guardrails/${g}/threshold`, v['threshold']);
      }
  }
  return p.list;
}

/** Check a spec of either kind. */
export function validateSpec(kind: DefinitionKind, spec: unknown): DefinitionProblem[] {
  return kind === 'agent' ? validateAgentSpec(spec) : validateSkillSpec(spec);
}

const schemaFor = (o: SkillOutput): Record<string, unknown> => {
  switch (o.type ?? 'string') {
    case 'number':
      return { type: 'number' };
    case 'integer':
      return { type: 'integer' };
    case 'boolean':
      return { type: 'boolean' };
    case 'choice':
      return { type: 'string', enum: [...(o.choices ?? [])] };
    case 'list':
      return { type: 'array', items: { type: 'string' } };
    default:
      return { type: 'string' };
  }
};

/**
 * The output contract for a skill's outputs: one property per enabled output, each with its value, a confidence
 * from 0 to 1 and a reason. A value may be null (left blank) when the model is not confident enough. This is the
 * JSON schema the Skills page shows and the runtime checks answers against.
 */
export function generateOutputContract(outputs: readonly SkillOutput[]): JsonSchemaObject {
  const properties: Record<string, unknown> = {};
  const live = outputs.filter((o) => o.enabled !== false);
  for (const o of live) {
    const value = schemaFor(o);
    properties[o.field] = {
      type: 'object',
      ...(o.description ? { description: o.description } : {}),
      properties: {
        value: { anyOf: [value, { type: 'null' }] },
        confidence: { type: 'number', minimum: 0, maximum: 1 },
        reason: { type: 'string' },
      },
      required: ['value', 'confidence', 'reason'],
      additionalProperties: false,
      ...(o.minConfidence !== undefined ? { 'x-min-confidence': o.minConfidence } : {}),
    };
  }
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties,
    required: live.map((o) => o.field),
    additionalProperties: false,
  };
}

/** The output contract a skill uses: its own, or the generated one. */
export function outputContractOf(spec: SkillSpec): JsonSchemaObject {
  return spec.outputContract ?? generateOutputContract(spec.outputs ?? []);
}

/** Problems that stop a save. */
export const blocksSave = (problems: readonly DefinitionProblem[]): DefinitionProblem[] => problems.filter((x) => x.blocks === 'save');
/** Problems that stop a publish (a save problem stops a publish too). */
export const blocksPublish = (problems: readonly DefinitionProblem[]): DefinitionProblem[] => problems.filter((x) => x.blocks !== 'warning');

/** The agent spec, narrowed. */
export const asAgent = (spec: unknown): AgentSpec => spec as AgentSpec;
/** The skill spec, narrowed. */
export const asSkill = (spec: unknown): SkillSpec => spec as SkillSpec;
