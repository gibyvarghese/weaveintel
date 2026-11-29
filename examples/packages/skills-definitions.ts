/**
 * Example: agents and skills as versioned rows a workspace owns
 *
 * `@weaveintel/skills/definitions` keeps every agent and skill as a tenant-scoped definition with numbered versions.
 * A person (in a form) or an assistant (through model tools) writes a draft; a person publishes it; the previous
 * version is kept, so a roll back is one call. What each change needs is configuration: by default nothing needs
 * approval except removing a definition for good, which needs two other people.
 *
 * This example walks the whole life of one skill and one agent:
 * - an assistant drafts a skill from a description with the `definition_draft` tool, as the person it works for;
 * - the draft is checked, published, changed with a merge patch, published again and rolled back;
 * - a tenant that wants approvals sets `approvals.publish: 1`, and the author cannot approve their own version;
 * - the agent links a prompt from the prompt library (a prompt binding) and pins its skill version;
 * - `planAgent` turns the published rows into what a host runs, with the provenance of every version used;
 * - the in-memory store passes the conformance contract a host's own store must pass.
 *
 * Reach for it when agents, skills and their prompts must be data that people and assistants change without code.
 * In memory, no keys, no network.
 *
 * Run: npx tsx examples/packages/skills-definitions.ts
 */
import assert from 'node:assert/strict';
import { weaveContext } from '@weaveintel/core';
import {
  createDefinitionRegister,
  createInMemoryDefinitionStore,
  createInMemoryPromptSource,
  definitionContractPassed,
  definitionTools,
  DefinitionError,
  planAgent,
  runDefinitionStoreContract,
  type SkillSpec,
} from '@weaveintel/skills/definitions';

// ─── 1. A register over a store, with approvals as configuration ──────────────────────────────────────────────
// The prompt library the definitions link to (in a product: the tenant's prompt rows).
const prompts = createInMemoryPromptSource({
  'triage.system': {
    prompt: { id: 'p1', key: 'triage.system', name: 'Triage system prompt', template: 'You triage incidents for {{tenant_name}}. Never close one yourself.', variables: JSON.stringify([{ name: 'tenant_name', type: 'string', required: true }]) },
    versions: [{ id: 'p1v1', prompt_id: 'p1', version: '1', status: 'published', template: 'You triage incidents for {{tenant_name}}. Never close one yourself.' }],
  },
});

const events: string[] = [];
const register = createDefinitionRegister({
  store: createInMemoryDefinitionStore(),
  prompts,
  // Per tenant: "strict" wants one approval to publish; everyone else keeps the default (none).
  policy: (tenantId) => (tenantId === 'strict' ? { approvals: { publish: 1 } } : {}),
  onEvent: (e) => {
    events.push(`${e.type} ${e.kind}:${e.key}${e.version ? ` v${e.version}` : ''}`);
  },
});

// ─── 2. An assistant drafts a skill from a description, through the tools ─────────────────────────────────────
const tools = definitionTools({ register });
const draftTool = tools.find((t) => t.schema.name === 'definition_draft')!;
assert.ok(!tools.some((t) => /publish|rollback|remove/.test(t.schema.name)), 'assistants draft; people publish');

const ctx = weaveContext({ tenantId: 'acme', userId: 'alice' }); // the assistant acts for Alice in Acme
const classify: SkillSpec = {
  name: 'Classify incident',
  description: 'Picks the category of a new incident from its short description.',
  kind: 'classifier',
  table: 'incident',
  inputs: ['short_description'],
  outputs: [{ field: 'category', type: 'choice', choices: ['network', 'hardware', 'software'], minConfidence: 0.7 }],
  instructions: 'Read the description and pick the closest category.',
};
const drafted = JSON.parse((await draftTool.invoke(ctx, { name: 'definition_draft', arguments: { kind: 'skill', key: 'classify_incident', spec: classify, note: 'From the triage brief.' } })).content);
assert.equal(drafted.saved.version, 1);
assert.equal(drafted.readyToPublish, true);

// ─── 3. A person publishes; a patch opens v2; publish again; roll back ────────────────────────────────────────
const alice = { id: 'alice' };
await register.publish({ tenantId: 'acme', actor: alice, kind: 'skill', key: 'classify_incident' });
await register.saveDraft({ tenantId: 'acme', actor: alice, kind: 'skill', key: 'classify_incident', patch: { outputs: [{ field: 'category', type: 'choice', choices: ['network', 'hardware', 'software', 'access'], minConfidence: 0.8 }] } });
await register.publish({ tenantId: 'acme', actor: alice, kind: 'skill', key: 'classify_incident' });
const diff = await register.diff('acme', 'skill', 'classify_incident', 1, 2);
assert.deepEqual(diff.map((d) => `${d.op} ${d.path}`), ['add /outputs/0/choices/3', 'change /outputs/0/minConfidence']);
await register.rollback({ tenantId: 'acme', actor: alice, kind: 'skill', key: 'classify_incident', toVersion: 1 });
const live = await register.resolve({ tenantId: 'acme', kind: 'skill', key: 'classify_incident' });
assert.equal(live?.version.version, 1);
const history = (await register.get('acme', 'skill', 'classify_incident'))!.versions.map((v) => `v${v.version} ${v.state} by ${v.author} (${v.source})`);
assert.deepEqual(history, ['v2 rolled_back by alice (person)', 'v1 live by alice (assistant)']);

// ─── 4. A tenant that wants an approval: the author cannot approve their own version ──────────────────────────
await register.create({ tenantId: 'strict', actor: alice, kind: 'skill', key: 'classify_incident', spec: classify });
await assert.rejects(register.publish({ tenantId: 'strict', actor: alice, kind: 'skill', key: 'classify_incident', approvedBy: ['alice'] }), (e: unknown) => e instanceof DefinitionError && e.code === 'needs_approval');
await register.publish({ tenantId: 'strict', actor: alice, kind: 'skill', key: 'classify_incident', approvedBy: ['bob'] });

// ─── 5. An agent with a prompt binding and a pinned skill version ─────────────────────────────────────────────
await register.create({
  tenantId: 'acme',
  actor: alice,
  kind: 'agent',
  key: 'triage',
  spec: {
    name: 'Incident triage',
    description: 'Triages new incidents: classifies them and proposes an assignment group.',
    mode: 'worker',
    prompt: { prompt: 'triage.system', version: '1', variables: { tenant_name: { from: 'context', key: 'tenant_name' } } },
    skills: [{ skill: 'classify_incident', versionPin: 1 }],
    tools: [{ tool: 'incident_update', permission: 'propose' }],
    autonomy: { default: 'suggest', minConfidence: 0.7 },
  },
});
await register.publish({ tenantId: 'acme', actor: alice, kind: 'agent', key: 'triage' });

// ─── 6. What runs: the plan, with provenance ─────────────────────────────────────────────────────────────────
const planned = await planAgent(register, { tenantId: 'acme', key: 'triage' }, { prompts, context: { tenant_name: 'Acme' } });
assert.ok(planned.ok);
assert.equal(planned.plan.systemPrompt, 'You triage incidents for Acme. Never close one yourself.');
assert.deepEqual(planned.plan.prompt, { key: 'triage.system', version: '1', selectedBy: 'pinned' });
assert.deepEqual(planned.plan.skills.map((s) => `${s.key}@${s.version}`), ['classify_incident@1']);
assert.deepEqual(planned.plan.provenance.map((p) => `${p.kind}:${p.key}@${p.version}`), ['agent:triage@1', 'skill:classify_incident@1']);
// Another tenant sees none of Acme's definitions.
assert.equal((await planAgent(register, { tenantId: 'globex', key: 'triage' })).ok, false);

// ─── 7. Removing for good needs two other people ──────────────────────────────────────────────────────────────
await assert.rejects(register.remove({ tenantId: 'acme', actor: alice, kind: 'agent', key: 'triage', approvedBy: ['bob'] }), /needs 2 approvals/);
await register.remove({ tenantId: 'acme', actor: alice, kind: 'agent', key: 'triage', approvedBy: ['bob', 'carol'] });

// ─── 8. A host's own store proves itself with the same contract ───────────────────────────────────────────────
assert.ok(definitionContractPassed(await runDefinitionStoreContract(() => createInMemoryDefinitionStore())));

console.log(events.join('\n'));
console.log('skills-definitions example: all assertions passed');
