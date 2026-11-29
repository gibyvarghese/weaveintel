// SPDX-License-Identifier: MIT
/**
 * The conformance contract for a `DefinitionStore`. A host that keeps definitions in its own tables runs this
 * against its adapter (in its own test runner) to prove the register will behave on it exactly as on the in-memory
 * store: tenant isolation, unique keys, refused stale writes, version ordering, and the register's main flows.
 * It returns pass/fail results and needs no test framework.
 */
import { createDefinitionRegister } from './register.js';
import type { DefinitionStore } from './store.js';
import type { DefinitionRecord, DefinitionVersion, SkillSpec } from './types.js';
import { canonicalJson } from './util.js';

export interface DefinitionContractCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly error?: string;
}

/** True when every check passed. */
export function definitionContractPassed(results: readonly DefinitionContractCheck[]): boolean {
  return results.length > 0 && results.every((r) => r.ok);
}

const T1 = 'contract-tenant-a';
const T2 = 'contract-tenant-b';
const AT = '2026-01-01T00:00:00.000Z';

function rec(id: string, tenantId: string, key: string, revision = 1): DefinitionRecord {
  return {
    id, tenantId, kind: 'skill', key, name: key, description: 'A contract skill.', status: 'draft', liveVersion: null, draftVersion: 1,
    latestVersion: 1, owner: 'p1', createdBy: 'p1', createdAt: AT, updatedAt: AT, revision,
  };
}

function ver(definitionId: string, tenantId: string, key: string, version: number): DefinitionVersion {
  return {
    id: `${definitionId}-v${version}`, definitionId, tenantId, kind: 'skill', key, version, state: 'draft',
    spec: { name: key, description: 'A contract skill.', kind: 'classifier', outputs: [{ field: 'category' }], instructions: 'Pick one.' } satisfies SkillSpec,
    contentHash: `h${version}`, basedOn: version > 1 ? version - 1 : null, author: 'p1', editors: ['p1'], source: 'person', diff: [],
    createdAt: AT, updatedAt: AT, submittedAt: null, publishedAt: null, publishedBy: null, approvedBy: [], note: null,
  };
}

/**
 * Run the contract. `makeStore` must return an EMPTY store each time it is called (a fresh schema, or a fresh
 * pair of tenants the store has never seen).
 */
export async function runDefinitionStoreContract(makeStore: () => DefinitionStore | Promise<DefinitionStore>): Promise<DefinitionContractCheck[]> {
  const results: DefinitionContractCheck[] = [];
  async function check(name: string, fn: (store: DefinitionStore) => Promise<void>): Promise<void> {
    try {
      await fn(await makeStore());
      results.push({ name, ok: true });
    } catch (err) {
      results.push({ name, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
  const expect = (cond: boolean, what: string): void => {
    if (!cond) throw new Error(what);
  };

  await check('insert then get returns the same row', async (s) => {
    expect(await s.insertDefinition(rec('d1', T1, 'alpha')), 'insert should succeed');
    const got = await s.getDefinition(T1, 'skill', 'alpha');
    expect(got?.id === 'd1' && got.revision === 1 && got.name === 'alpha', 'get should return the inserted row');
  });
  await check('a key is unique per tenant and kind', async (s) => {
    await s.insertDefinition(rec('d1', T1, 'alpha'));
    expect(!(await s.insertDefinition(rec('d2', T1, 'alpha'))), 'a second insert of the same key should be refused');
    expect(await s.insertDefinition(rec('d3', T2, 'alpha')), 'the same key in another tenant should be allowed');
  });
  await check('tenants never see each other', async (s) => {
    await s.insertDefinition(rec('d1', T1, 'alpha'));
    await s.putVersion(ver('d1', T1, 'alpha', 1));
    expect((await s.getDefinition(T2, 'skill', 'alpha')) === null, 'another tenant must not read the row');
    expect((await s.listDefinitions(T2)).length === 0, 'another tenant must not list the row');
    expect((await s.getVersion(T2, 'd1', 1)) === null, 'another tenant must not read the version');
    expect((await s.listVersions(T2, 'd1')).length === 0, 'another tenant must not list the versions');
  });
  await check('a stale revision is refused and writes nothing', async (s) => {
    await s.insertDefinition(rec('d1', T1, 'alpha'));
    expect(await s.updateDefinition({ ...rec('d1', T1, 'alpha', 2), name: 'beta' }, 1), 'update at the stored revision should succeed');
    expect(!(await s.updateDefinition({ ...rec('d1', T1, 'alpha', 3), name: 'gamma' }, 1)), 'update at an old revision should be refused');
    expect((await s.getDefinition(T1, 'skill', 'alpha'))?.name === 'beta', 'the refused update must not have written');
  });
  await check('versions list newest first and put replaces', async (s) => {
    await s.insertDefinition(rec('d1', T1, 'alpha'));
    for (const n of [1, 2, 3]) await s.putVersion(ver('d1', T1, 'alpha', n));
    await s.putVersion({ ...ver('d1', T1, 'alpha', 2), state: 'live' });
    const list = await s.listVersions(T1, 'd1');
    expect(list.map((v) => v.version).join(',') === '3,2,1', 'versions should be newest first');
    expect(list.find((v) => v.version === 2)?.state === 'live', 'put should replace the version');
    expect(canonicalJson((await s.getVersion(T1, 'd1', 1))?.spec) === canonicalJson(ver('d1', T1, 'alpha', 1).spec), 'spec should round-trip');
  });
  await check('list filters by kind and status', async (s) => {
    await s.insertDefinition(rec('d1', T1, 'alpha'));
    await s.insertDefinition({ ...rec('d2', T1, 'beta'), status: 'live' });
    await s.insertDefinition({ ...rec('d3', T1, 'gamma'), kind: 'agent' });
    expect((await s.listDefinitions(T1, { kind: 'skill' })).length === 2, 'kind filter');
    expect((await s.listDefinitions(T1, { status: 'live' })).map((d) => d.key).join() === 'beta', 'status filter');
    expect((await s.listDefinitions(T1, { status: ['live', 'draft'], kind: 'skill' })).length === 2, 'status list filter');
  });
  await check('delete removes the definition and its versions', async (s) => {
    await s.insertDefinition(rec('d1', T1, 'alpha'));
    await s.putVersion(ver('d1', T1, 'alpha', 1));
    await s.deleteDefinition(T2, 'd1'); // the wrong tenant deletes nothing
    expect((await s.getDefinition(T1, 'skill', 'alpha')) !== null, 'another tenant must not delete the row');
    await s.deleteDefinition(T1, 'd1');
    expect((await s.getDefinition(T1, 'skill', 'alpha')) === null && (await s.listVersions(T1, 'd1')).length === 0, 'delete should remove both');
  });
  await check('the register runs on the store: create, publish, change, roll back', async (s) => {
    const reg = createDefinitionRegister({ store: s });
    const actor = { id: 'p1' };
    const spec: SkillSpec = { name: 'Alpha', description: 'Classifies a request into a category.', kind: 'classifier', outputs: [{ field: 'category' }], instructions: 'Pick one.' };
    await reg.create({ tenantId: T1, actor, kind: 'skill', key: 'alpha', spec });
    await reg.publish({ tenantId: T1, actor, kind: 'skill', key: 'alpha' });
    await reg.saveDraft({ tenantId: T1, actor, kind: 'skill', key: 'alpha', patch: { instructions: 'Pick the best one.' } });
    await reg.publish({ tenantId: T1, actor, kind: 'skill', key: 'alpha' });
    expect((await reg.resolve({ tenantId: T1, kind: 'skill', key: 'alpha' }))?.version.version === 2, 'v2 should be live');
    await reg.rollback({ tenantId: T1, actor, kind: 'skill', key: 'alpha', toVersion: 1 });
    const r = await reg.resolve({ tenantId: T1, kind: 'skill', key: 'alpha' });
    expect(r?.version.version === 1 && r.spec.instructions === 'Pick one.', 'v1 should be live again');
    expect((await reg.resolve({ tenantId: T2, kind: 'skill', key: 'alpha' })) === null, 'another tenant must not resolve it');
  });
  return results;
}
