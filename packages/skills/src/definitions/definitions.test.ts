// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { weaveContext } from '@weaveintel/core';
import {
  createDefinitionRegister,
  createInMemoryDefinitionStore,
  createInMemoryPromptSource,
  checkPromptBinding,
  definitionContractPassed,
  definitionFromRow,
  definitionToRow,
  definitionTools,
  DefinitionError,
  generateOutputContract,
  planAgent,
  autonomyFor,
  resolvePromptBinding,
  runDefinitionStoreContract,
  toSkillDefinition,
  versionFromRow,
  versionToRow,
  type AgentSpec,
  type DefinitionEvent,
  type DefinitionPolicy,
  type SkillSpec,
} from './index.js';

const T = 'acme';
const alice = { id: 'alice' };
const bob = { id: 'bob' };
const carol = { id: 'carol' };

const classify: SkillSpec = {
  name: 'Classify incident',
  description: 'Picks the category and impact of a new incident from its short description.',
  kind: 'classifier',
  table: 'incident',
  inputs: ['short_description', 'caller.department'],
  outputs: [
    { field: 'category', type: 'choice', choices: ['network', 'hardware', 'software'], minConfidence: 0.7 },
    { field: 'impact', type: 'integer', minConfidence: 0.6 },
  ],
  instructions: 'Read the description and pick the closest category.',
  examples: [{ input: 'VPN drops every hour', expected: { category: 'network' } }],
  tests: [{ key: 'T-001', input: { short_description: 'Laptop will not boot' }, expected: { category: 'hardware' } }],
};

const triage: AgentSpec = {
  name: 'Incident triage',
  description: 'Triages new incidents: classifies them and suggests an assignment group.',
  mode: 'worker',
  instructions: 'Triage the incident you are given.',
  skills: [{ skill: 'classify_incident' }],
  tools: [{ tool: 'incident_update', permission: 'propose' }],
  autonomy: { default: 'suggest', actions: { set_category: 'alone' }, minConfidence: 0.7 },
};

function setup(opts: { policy?: DefinitionPolicy | ((t: string) => DefinitionPolicy); lineage?: (t: string) => string[]; prompts?: ReturnType<typeof createInMemoryPromptSource> } = {}) {
  const store = createInMemoryDefinitionStore();
  const events: DefinitionEvent[] = [];
  let n = 0;
  const register = createDefinitionRegister({
    store,
    ...(opts.policy ? { policy: opts.policy } : {}),
    ...(opts.lineage ? { lineage: opts.lineage } : {}),
    ...(opts.prompts ? { prompts: opts.prompts } : {}),
    onEvent: (e) => {
      events.push(e);
    },
    clock: () => new Date(Date.UTC(2026, 0, 1, 0, 0, n++)).toISOString(),
  });
  return { store, register, events };
}

async function expectRefusal(p: Promise<unknown>, code: DefinitionError['code']): Promise<DefinitionError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(DefinitionError);
    expect((err as DefinitionError).code).toBe(code);
    return err as DefinitionError;
  }
  throw new Error(`expected a ${code} refusal`);
}

describe('definition register: drafts, publish, roll back', () => {
  it('creates a draft that does not run until it is published', async () => {
    const { register, events } = setup();
    const { definition, version } = await register.create({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident', spec: classify });
    expect(definition.status).toBe('draft');
    expect(version).toMatchObject({ version: 1, state: 'draft', author: 'alice', source: 'person', basedOn: null });
    expect(version.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(await register.resolve({ tenantId: T, kind: 'skill', key: 'classify_incident' })).toBeNull();

    const pub = await register.publish({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident' });
    expect(pub.definition).toMatchObject({ status: 'live', liveVersion: 1, draftVersion: null });
    expect(pub.version).toMatchObject({ state: 'live', publishedBy: 'alice', approvedBy: [] });
    const r = await register.resolve({ tenantId: T, kind: 'skill', key: 'classify_incident' });
    expect(r?.version.version).toBe(1);
    expect(r?.inherited).toBe(false);
    expect(events.map((e) => e.type)).toEqual(['definition.created', 'version.published']);
  });

  it('opens a new draft from the live version with a patch, keeps a diff, then rolls back', async () => {
    const { register } = setup();
    await register.create({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident', spec: classify });
    await register.publish({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident' });

    const d2 = await register.saveDraft({ tenantId: T, actor: { id: 'alice', via: 'assistant' }, kind: 'skill', key: 'classify_incident', patch: { outputs: [{ field: 'category', type: 'choice', choices: ['network', 'hardware', 'software', 'access'], minConfidence: 0.8 }], whenToUse: 'New incidents only.' } });
    expect(d2.version).toMatchObject({ version: 2, basedOn: 1, state: 'draft', source: 'assistant' });
    expect(d2.version.diff.map((x) => `${x.op} ${x.path}`)).toEqual(
      expect.arrayContaining(['change /outputs/0/minConfidence', 'add /outputs/0/choices/3', 'remove /outputs/1', 'add /whenToUse']),
    );
    // The live version still runs while the draft is open.
    expect((await register.resolve({ tenantId: T, kind: 'skill', key: 'classify_incident' }))?.version.version).toBe(1);

    await register.publish({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident' });
    const got = await register.get(T, 'skill', 'classify_incident');
    expect(got?.versions.map((v) => `${v.version}:${v.state}`)).toEqual(['2:live', '1:retired']);

    const rb = await register.rollback({ tenantId: T, actor: bob, kind: 'skill', key: 'classify_incident', toVersion: 1 });
    expect(rb.definition.liveVersion).toBe(1);
    expect((await register.get(T, 'skill', 'classify_incident'))?.versions.map((v) => `${v.version}:${v.state}`)).toEqual(['2:rolled_back', '1:live']);
    expect(await register.diff(T, 'skill', 'classify_incident', 1, 2)).toContainEqual({ path: '/whenToUse', op: 'add', after: 'New incidents only.' });
    await expectRefusal(register.rollback({ tenantId: T, actor: bob, kind: 'skill', key: 'classify_incident', toVersion: 1 }), 'bad_state');
  });

  it('refuses a malformed spec, saves an incomplete one as a draft, and refuses to publish it', async () => {
    const { register } = setup();
    const bad = await expectRefusal(register.create({ tenantId: T, actor: alice, kind: 'skill', key: 'x1', spec: { ...classify, kind: 'guesser' as never, model: { modelId: 'gpt-x' } as never } }), 'invalid');
    expect(bad.problems.map((p) => p.path)).toEqual(expect.arrayContaining(['/kind', '/model/modelId']));
    await expectRefusal(register.create({ tenantId: T, actor: alice, kind: 'skill', key: 'Bad Key', spec: classify }), 'invalid');

    await register.create({ tenantId: T, actor: alice, kind: 'skill', key: 'half_done', spec: { name: 'Half done', description: '', kind: 'scorer' } });
    const report = await register.check({ tenantId: T, kind: 'skill', key: 'half_done' });
    expect(report.ok).toBe(false);
    expect(report.problems.filter((p) => p.blocks === 'publish').map((p) => p.path)).toEqual(expect.arrayContaining(['/description', '/outputs', '/instructions']));
    const err = await expectRefusal(register.publish({ tenantId: T, actor: alice, kind: 'skill', key: 'half_done' }), 'not_ready');
    expect(err.problems.length).toBeGreaterThan(0);
    await expectRefusal(register.create({ tenantId: T, actor: alice, kind: 'skill', key: 'half_done', spec: classify }), 'exists');
  });

  it('refuses a save that names a stale revision (two people editing at once)', async () => {
    const { register } = setup();
    const c = await register.create({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident', spec: classify });
    await register.saveDraft({ tenantId: T, actor: bob, kind: 'skill', key: 'classify_incident', patch: { instructions: 'Bob was here.' }, expectedRevision: c.definition.revision });
    await expectRefusal(register.saveDraft({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident', patch: { instructions: 'Alice too.' }, expectedRevision: c.definition.revision }), 'conflict');
  });

  it('discards a draft into history, pauses and resumes, duplicates', async () => {
    const { register } = setup();
    await register.create({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident', spec: classify });
    await expectRefusal(register.discardDraft({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident' }), 'bad_state');
    await register.publish({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident' });
    await register.saveDraft({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident', patch: { name: 'Renamed' } });
    expect((await register.get(T, 'skill', 'classify_incident'))?.definition.name).toBe('Renamed');
    const d = await register.discardDraft({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident' });
    expect(d).toMatchObject({ draftVersion: null, name: 'Classify incident' });
    await expectRefusal(register.saveDraft({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident', from: 2, patch: { name: 'x' } }), 'bad_state');
    await expectRefusal(register.rollback({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident', toVersion: 2 }), 'bad_state');

    await register.pause({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident' });
    expect(await register.resolve({ tenantId: T, kind: 'skill', key: 'classify_incident' })).toBeNull();
    expect(await register.resolve({ tenantId: T, kind: 'skill', key: 'classify_incident', includePaused: true })).not.toBeNull();
    await register.resume({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident' });

    const copy = await register.duplicate({ tenantId: T, actor: bob, kind: 'skill', key: 'classify_incident', newKey: 'classify_request', name: 'Classify request' });
    expect(copy.version).toMatchObject({ version: 1, state: 'draft', author: 'bob' });
    expect(copy.version.spec.name).toBe('Classify request');
  });
});

describe('definition register: approvals are configuration', () => {
  it('needs nobody by default, and a configured count of people who did not write it', async () => {
    const { register } = setup({ policy: (t) => (t === 'strict' ? { approvals: { publish: 1 } } : {}) });
    await register.create({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident', spec: classify });
    await register.publish({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident' });

    const S = 'strict';
    await register.create({ tenantId: S, actor: alice, kind: 'skill', key: 'classify_incident', spec: classify });
    await expectRefusal(register.publish({ tenantId: S, actor: alice, kind: 'skill', key: 'classify_incident' }), 'needs_approval');
    await expectRefusal(register.publish({ tenantId: S, actor: alice, kind: 'skill', key: 'classify_incident', approvedBy: ['alice'] }), 'needs_approval');
    // Bob edits too: now neither Alice nor Bob can approve it.
    await register.saveDraft({ tenantId: S, actor: bob, kind: 'skill', key: 'classify_incident', patch: { instructions: 'Edited by Bob.' } });
    await expectRefusal(register.publish({ tenantId: S, actor: alice, kind: 'skill', key: 'classify_incident', approvedBy: ['bob'] }), 'needs_approval');
    // Carol, who wrote none of it, publishing is the approval.
    const pub = await register.publish({ tenantId: S, actor: carol, kind: 'skill', key: 'classify_incident' });
    expect(pub.version.approvedBy).toEqual(['carol']);
    expect(pub.version.editors).toEqual(['alice', 'bob']);
  });

  it('can require a review before publishing; a change in review goes back to draft', async () => {
    const { register } = setup({ policy: { requireReview: true } });
    await register.create({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident', spec: classify });
    await expectRefusal(register.publish({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident' }), 'needs_review');
    const sub = await register.submit({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident' });
    expect(sub.version.state).toBe('review');
    await register.saveDraft({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident', patch: { instructions: 'Changed in review.' } });
    expect((await register.get(T, 'skill', 'classify_incident'))?.versions[0]?.state).toBe('draft');
    await register.submit({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident' });
    await register.publish({ tenantId: T, actor: bob, kind: 'skill', key: 'classify_incident' });
  });

  it('removing for good needs two people besides the one asking', async () => {
    const { register, store, events } = setup();
    await register.create({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident', spec: classify });
    await expectRefusal(register.remove({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident' }), 'needs_approval');
    await expectRefusal(register.remove({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident', approvedBy: ['alice', 'bob'] }), 'needs_approval');
    await register.remove({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident', approvedBy: ['bob', 'carol'] });
    expect(store.size()).toEqual({ definitions: 0, versions: 0 });
    expect(events.at(-1)).toMatchObject({ type: 'definition.removed', approvedBy: ['bob', 'carol'] });
  });

  it('retires, and a roll back brings a retired definition back', async () => {
    const { register } = setup();
    await register.create({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident', spec: classify });
    await register.publish({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident' });
    await register.retire({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident' });
    expect(await register.resolve({ tenantId: T, kind: 'skill', key: 'classify_incident' })).toBeNull();
    await register.rollback({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident', toVersion: 1 });
    expect((await register.resolve({ tenantId: T, kind: 'skill', key: 'classify_incident' }))?.definition.status).toBe('live');
  });
});

describe('definition register: tenants and lineage', () => {
  it('keeps tenants apart and lets a tenant use its lineage until it has its own', async () => {
    const { register } = setup({ lineage: (t) => (t === T ? ['platform'] : []) });
    await register.create({ tenantId: 'platform', actor: { id: 'pack', via: 'pack' }, kind: 'skill', key: 'classify_incident', spec: classify });
    await register.publish({ tenantId: 'platform', actor: { id: 'pack', via: 'pack' }, kind: 'skill', key: 'classify_incident' });

    const inherited = await register.resolve({ tenantId: T, kind: 'skill', key: 'classify_incident' });
    expect(inherited).toMatchObject({ ownerTenantId: 'platform', inherited: true });
    expect(await register.resolve({ tenantId: 'other', kind: 'skill', key: 'classify_incident' })).toBeNull();
    expect(await register.list(T)).toEqual([]);

    // A draft of its own does not shadow the shipped one; once published, it does.
    await register.create({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident', spec: { ...classify, instructions: 'Acme rules.' } });
    expect((await register.resolve({ tenantId: T, kind: 'skill', key: 'classify_incident' }))?.ownerTenantId).toBe('platform');
    await register.publish({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident' });
    expect((await register.resolve({ tenantId: T, kind: 'skill', key: 'classify_incident' }))?.spec.instructions).toBe('Acme rules.');
    // Retiring its own turns it off, rather than silently falling back to the shipped one.
    await register.retire({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident' });
    expect(await register.resolve({ tenantId: T, kind: 'skill', key: 'classify_incident' })).toBeNull();
  });

  it('refuses a call with no tenant or no accountable person', async () => {
    const { register } = setup();
    await expectRefusal(register.create({ tenantId: '', actor: alice, kind: 'skill', key: 'k', spec: classify }), 'no_tenant');
    await expectRefusal(register.create({ tenantId: T, actor: { id: '' }, kind: 'skill', key: 'k', spec: classify }), 'invalid');
  });
});

describe('agents: references, workers and plans', () => {
  it('publishes an agent only when its skills are live, honours version pins and stops loops', async () => {
    const { register } = setup();
    await register.create({ tenantId: T, actor: alice, kind: 'agent', key: 'triage', spec: triage });
    const e = await expectRefusal(register.publish({ tenantId: T, actor: alice, kind: 'agent', key: 'triage' }), 'not_ready');
    expect(e.problems.map((p) => p.message)).toContain('Skill classify_incident is not live.');

    await register.create({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident', spec: classify });
    await register.publish({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident' });
    await register.publish({ tenantId: T, actor: alice, kind: 'agent', key: 'triage' });

    await register.saveDraft({ tenantId: T, actor: alice, kind: 'agent', key: 'triage', patch: { skills: [{ skill: 'classify_incident', versionPin: 4 }] } });
    expect((await register.check({ tenantId: T, kind: 'agent', key: 'triage' })).problems.map((p) => p.message)).toContain('Skill classify_incident has no published version 4.');
    await register.discardDraft({ tenantId: T, actor: alice, kind: 'agent', key: 'triage' });

    // A worker list only on a supervisor, and no delegation loops.
    await expectRefusal(register.saveDraft({ tenantId: T, actor: alice, kind: 'agent', key: 'triage', patch: { workers: ['lead'] } }), 'invalid');
    await register.create({ tenantId: T, actor: alice, kind: 'agent', key: 'lead', spec: { name: 'Lead', description: 'Leads the service desk and delegates to specialists.', mode: 'supervisor', instructions: 'Delegate.', workers: ['triage'] } });
    await register.publish({ tenantId: T, actor: alice, kind: 'agent', key: 'lead' });
    await register.saveDraft({ tenantId: T, actor: alice, kind: 'agent', key: 'triage', patch: { mode: 'supervisor', workers: ['lead'] } });
    expect((await register.check({ tenantId: T, kind: 'agent', key: 'triage' })).problems.map((p) => p.message)).toContain('Agent lead already delegates back to triage, which would loop.');
  });

  it('plans an agent with its prompt, skills, workers and provenance', async () => {
    const prompts = createInMemoryPromptSource({
      'triage.system': {
        prompt: { id: 'p1', key: 'triage.system', name: 'Triage system', template: 'You triage incidents for {{tenant_name}}.', variables: JSON.stringify([{ name: 'tenant_name', type: 'string', required: true }]) },
        versions: [
          { id: 'pv1', prompt_id: 'p1', version: '1', status: 'published', template: 'You triage incidents for {{tenant_name}}.' },
          { id: 'pv2', prompt_id: 'p1', version: '2', status: 'published', is_active: true, template: 'You are the triage agent for {{tenant_name}}. Be brief.' },
        ],
      },
    });
    const { register } = setup({ prompts });
    await register.create({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident', spec: classify });
    await register.publish({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident' });
    await register.create({
      tenantId: T, actor: alice, kind: 'agent', key: 'triage',
      spec: { ...triage, prompt: { prompt: 'triage.system', variables: { tenant_name: { from: 'context', key: 'tenant_name' } } } },
    });
    await register.publish({ tenantId: T, actor: alice, kind: 'agent', key: 'triage' });
    await register.create({ tenantId: T, actor: alice, kind: 'agent', key: 'lead', spec: { name: 'Lead', description: 'Leads the service desk and delegates to specialists.', mode: 'supervisor', instructions: 'Delegate to the right specialist.', workers: ['triage'], budget: { maxSteps: 8 } } });
    await register.publish({ tenantId: T, actor: alice, kind: 'agent', key: 'lead' });

    const r = await planAgent(register, { tenantId: T, key: 'lead' }, { prompts, context: { tenant_name: 'Acme' } });
    if (!r.ok) throw new Error(r.message);
    expect(r.plan).toMatchObject({ key: 'lead', mode: 'supervisor', systemPrompt: 'Delegate to the right specialist.', budget: { maxSteps: 8 } });
    const worker = r.plan.workers[0]!;
    expect(worker.systemPrompt).toBe('You are the triage agent for Acme. Be brief.');
    expect(worker.prompt).toEqual({ key: 'triage.system', version: '2', selectedBy: 'active_flag' });
    expect(worker.skills.map((s) => [s.key, s.version, s.definition.category])).toEqual([['classify_incident', 1, 'analysis']]);
    expect(r.plan.provenance.map((p) => `${p.kind}:${p.key}@${p.version}`)).toEqual(['agent:lead@1', 'agent:triage@1', 'skill:classify_incident@1']);
    expect(autonomyFor(worker, 'set_category', 0.9)).toBe('alone');
    expect(autonomyFor(worker, 'set_category', 0.5)).toBe('suggest');
    expect(autonomyFor(worker, 'close')).toBe('suggest');

    const missing = await planAgent(register, { tenantId: T, key: 'triage' }, { prompts });
    expect(missing).toMatchObject({ ok: false, code: 'PROMPT' });
    await register.pause({ tenantId: T, actor: alice, kind: 'agent', key: 'triage' });
    expect(await planAgent(register, { tenantId: T, key: 'lead' }, { prompts, context: { tenant_name: 'Acme' } })).toMatchObject({ ok: false, code: 'WORKER_NOT_LIVE' });
  });

  it('turns a published skill into a SkillDefinition with its output contract', async () => {
    const { register } = setup();
    await register.create({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident', spec: classify });
    await register.publish({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident' });
    const s = toSkillDefinition((await register.resolve({ tenantId: T, kind: 'skill', key: 'classify_incident' }))!);
    expect(s).toMatchObject({ id: 'classify_incident', version: '1', category: 'analysis', summary: classify.description, lifecycle: 'active' });
    expect(s.outputGuidance).toContain('category at 0.7');
    const schema = JSON.parse(s.outputContract!.schemaJson!);
    expect(schema.required).toEqual(['category', 'impact']);
    expect(schema.properties.category.properties.value.anyOf[0]).toEqual({ type: 'string', enum: ['network', 'hardware', 'software'] });
  });
});

describe('prompt bindings', () => {
  const prompts = createInMemoryPromptSource({
    'classify.prompt': {
      prompt: { id: 'p9', key: 'classify.prompt', name: 'Classify', template: 'Classify: {{text}}', variables: JSON.stringify([{ name: 'text', type: 'string', required: true }]) },
      versions: [
        { id: 'a', prompt_id: 'p9', version: '1', status: 'published', template: 'Classify: {{text}}' },
        { id: 'b', prompt_id: 'p9', version: '2', status: 'draft', template: 'Classify carefully: {{text}}' },
      ],
    },
  });

  it('renders a pinned version and follows the live one when unpinned', async () => {
    const pinned = await resolvePromptBinding({ prompt: 'classify.prompt', version: '2', variables: { text: { from: 'input', path: 'short_description' } } }, prompts, { tenantId: T, input: { short_description: 'VPN down' } });
    expect(pinned).toMatchObject({ ok: true, text: 'Classify carefully: VPN down', version: '2', selectedBy: 'pinned' });
    const live = await resolvePromptBinding({ prompt: 'classify.prompt', variables: { text: { value: 'printer' } } }, prompts, { tenantId: T });
    expect(live).toMatchObject({ ok: true, text: 'Classify: printer', version: '1', selectedBy: 'latest_published' });
    expect(await resolvePromptBinding({ prompt: 'classify.prompt', version: '7' }, prompts, { tenantId: T })).toMatchObject({ ok: false, code: 'VERSION_NOT_FOUND' });
    expect(await resolvePromptBinding({ prompt: 'classify.prompt' }, prompts, { tenantId: T })).toMatchObject({ ok: false, code: 'MISSING_VARIABLE' });
    expect(await resolvePromptBinding({ prompt: 'nope' }, prompts, { tenantId: T })).toMatchObject({ ok: false, code: 'PROMPT_NOT_FOUND' });
  });

  it('checks a binding before publishing', async () => {
    const problems = await checkPromptBinding({ prompt: 'classify.prompt', version: '2', variables: { extra: { value: 'x' } } }, prompts, T);
    expect(problems.map((p) => `${p.blocks} ${p.path}`)).toEqual(['publish /prompt/version', 'publish /prompt/variables/text', 'warning /prompt/variables/extra']);
    const { register } = setup({ prompts });
    await register.create({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident', spec: { ...classify, prompt: { prompt: 'classify.prompt' } } });
    const err = await expectRefusal(register.publish({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident' }), 'not_ready');
    expect(err.message).toContain('needs text');
  });
});

describe('assistant tools', () => {
  it('drafts from a description, patches, checks and lists, as the person and never publishes', async () => {
    const { register } = setup();
    const tools = definitionTools({ register });
    const names = tools.map((t) => t.schema.name);
    expect(names).toEqual(['definition_list', 'definition_read', 'definition_draft', 'definition_check', 'definition_versions']);
    for (const n of names) expect(n).toMatch(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/);
    const tool = (n: string) => tools.find((t) => t.schema.name === n)!;
    const ctx = weaveContext({ tenantId: T, userId: 'alice' });

    const created = await tool('definition_draft').invoke(ctx, { name: 'definition_draft', arguments: { kind: 'skill', key: 'classify_incident', spec: classify, note: 'From the triage brief.' } });
    expect(created.isError).toBeFalsy();
    expect(JSON.parse(created.content)).toMatchObject({ saved: { version: 1, state: 'draft' }, readyToPublish: true });
    const v = (await register.get(T, 'skill', 'classify_incident'))!.versions[0]!;
    expect(v).toMatchObject({ author: 'alice', source: 'assistant', note: 'From the triage brief.' });

    const patched = await tool('definition_draft').invoke(ctx, { name: 'definition_draft', arguments: { kind: 'skill', key: 'classify_incident', patch: { instructions: null } } });
    expect(JSON.parse(patched.content)).toMatchObject({ readyToPublish: false });

    const bad = await tool('definition_draft').invoke(ctx, { name: 'definition_draft', arguments: { kind: 'skill', key: 'classify_incident', patch: { kind: 'oracle' } } });
    expect(bad.isError).toBe(true);
    expect(JSON.parse(bad.content)).toMatchObject({ code: 'invalid', problems: [{ path: '/kind' }] });

    const list = JSON.parse((await tool('definition_list').invoke(ctx, { name: 'definition_list', arguments: {} })).content);
    expect(list).toEqual([expect.objectContaining({ key: 'classify_incident', status: 'draft', draftVersion: 1 })]);
    const read = JSON.parse((await tool('definition_read').invoke(ctx, { name: 'definition_read', arguments: { kind: 'skill', key: 'classify_incident' } })).content);
    expect(read.version.spec.instructions).toBeUndefined();
    const versions = JSON.parse((await tool('definition_versions').invoke(ctx, { name: 'definition_versions', arguments: { kind: 'skill', key: 'classify_incident' } })).content);
    expect(versions[0]).toMatchObject({ version: 1, state: 'draft', source: 'assistant' });
    const check = JSON.parse((await tool('definition_check').invoke(ctx, { name: 'definition_check', arguments: { kind: 'skill', key: 'classify_incident' } })).content);
    expect(check.ok).toBe(false);

    const anon = await tool('definition_list').invoke(weaveContext({}), { name: 'definition_list', arguments: {} });
    expect(anon.isError).toBe(true);
    const other = JSON.parse((await tool('definition_list').invoke(weaveContext({ tenantId: 'other', userId: 'zed' }), { name: 'definition_list', arguments: {} })).content);
    expect(other).toEqual([]);
  });
});

describe('store contract and rows', () => {
  it('the in-memory store passes the conformance contract', async () => {
    const results = await runDefinitionStoreContract(() => createInMemoryDefinitionStore());
    expect(results.filter((r) => !r.ok)).toEqual([]);
    expect(definitionContractPassed(results)).toBe(true);
  });

  it('a store that leaks across tenants fails the contract', async () => {
    const leaky = () => {
      const s = createInMemoryDefinitionStore();
      return { ...s, getDefinition: async (_t: string, kind: 'agent' | 'skill', key: string) => (await s.getDefinition('contract-tenant-a', kind, key)) ?? s.getDefinition('contract-tenant-b', kind, key) };
    };
    const results = await runDefinitionStoreContract(leaky);
    expect(definitionContractPassed(results)).toBe(false);
    expect(results.find((r) => r.name === 'tenants never see each other')?.ok).toBe(false);
  });

  it('rows round-trip through the codecs', async () => {
    const { register } = setup();
    const { definition, version } = await register.create({ tenantId: T, actor: alice, kind: 'skill', key: 'classify_incident', spec: classify });
    expect(definitionFromRow(definitionToRow(definition))).toEqual(definition);
    const row = versionToRow(version);
    expect(typeof row['spec']).toBe('string');
    expect(versionFromRow(row)).toEqual(version);
  });

  it('generates an output contract from outputs, leaving switched-off ones out', () => {
    const c = generateOutputContract([{ field: 'a', type: 'boolean' }, { field: 'b', enabled: false }, { field: 'c', type: 'list', minConfidence: 0.5 }]);
    expect(c['required']).toEqual(['a', 'c']);
    expect((c['properties'] as Record<string, Record<string, unknown>>)['c']?.['x-min-confidence']).toBe(0.5);
  });
});
