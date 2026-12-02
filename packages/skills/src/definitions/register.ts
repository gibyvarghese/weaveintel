// SPDX-License-Identifier: MIT
/**
 * The definition register: create, change, publish and roll back agents and skills as versioned rows.
 *
 * --- For someone new to this ---
 * Think of each agent or skill as a document with a version history. You open a draft (by hand in a form, or by
 * asking an assistant, which writes the draft for you), save it as often as you like, check it, and publish it. Publishing
 * makes that version the one that runs and keeps the previous one, so "roll back" is one step. Nothing a draft does
 * reaches a running agent until it is published.
 *
 * What each change needs is configuration (`DefinitionPolicy`): by default nothing needs approval except removing a
 * definition for good, which needs two people besides the person asking. The register never runs an approval
 * queue itself: the host's approvals collect the decision, and the call says who approved (`approvedBy`). The
 * register checks the count and that nobody approved their own change.
 *
 * The register is multi-tenant by construction: every call names a tenant, the store is scoped by it, and a
 * definition can only refer to skills, workers and prompts its tenant can see (its own, or its lineage's).
 */
import { newUUIDv7 } from '@weaveintel/core';
import { checkPromptBinding, type PromptSource } from './prompt-binding.js';
import type { DefinitionListFilter, DefinitionStore } from './store.js';
import {
  DEFAULT_DEFINITION_POLICY,
  DefinitionError,
  type AgentSpec,
  type DefinitionActor,
  type DefinitionDiffEntry,
  type DefinitionEvent,
  type DefinitionKind,
  type DefinitionPolicy,
  type DefinitionProblem,
  type DefinitionRecord,
  type DefinitionSource,
  type DefinitionSpec,
  type DefinitionVersion,
  type GovernedChange,
  type SkillSpec,
} from './types.js';
import { contentHash, diffSpecs, mergePatch, plainCopy } from './util.js';
import { blocksPublish, blocksSave, isDefinitionKey, isDefinitionKind, validateSpec } from './validate.js';

/** Extra checks a host runs before publishing (an evaluation gate, a regression suite). */
export type PublishCheck = (input: {
  readonly tenantId: string;
  readonly definition: DefinitionRecord;
  readonly version: DefinitionVersion;
}) => Promise<readonly DefinitionProblem[]> | readonly DefinitionProblem[];

export interface DefinitionRegisterOptions {
  readonly store: DefinitionStore;
  /** The policy, fixed or read per tenant and kind (from the host's settings rows). */
  readonly policy?: DefinitionPolicy | ((tenantId: string, kind: DefinitionKind) => DefinitionPolicy | Promise<DefinitionPolicy>);
  /** Used to check prompt bindings. Without it, bindings are checked for shape only. */
  readonly prompts?: PromptSource;
  /** Host checks run at publish (after the built-in ones). */
  readonly checks?: readonly PublishCheck[];
  /**
   * Tenants whose definitions this tenant may use, nearest first, after its own (for example a parent organisation
   * and then the platform's shipped definitions). Default: none.
   */
  readonly lineage?: (tenantId: string) => readonly string[] | Promise<readonly string[]>;
  /** Called after every change, for audit and notifications. Failures are swallowed: it is never load-bearing. */
  readonly onEvent?: (event: DefinitionEvent) => void | Promise<void>;
  readonly clock?: () => string;
  readonly idFactory?: () => string;
}

/** Who acts, on which tenant. */
export interface DefinitionCall {
  readonly tenantId: string;
  readonly actor: DefinitionActor;
}

/** A definition with one of its versions. */
export interface DefinitionWithVersion<K extends DefinitionKind = DefinitionKind> {
  readonly definition: DefinitionRecord;
  readonly version: DefinitionVersion<DefinitionSpec<K>>;
}

/** The result of `check`: every problem, and whether it could be published as it stands. */
export interface DefinitionCheckReport {
  readonly ok: boolean;
  readonly version: number;
  readonly problems: readonly DefinitionProblem[];
}

/** A resolved definition: the version that runs for a tenant, and whose it is. */
export interface ResolvedDefinition<K extends DefinitionKind = DefinitionKind> {
  readonly definition: DefinitionRecord;
  readonly version: DefinitionVersion<DefinitionSpec<K>>;
  readonly spec: DefinitionSpec<K>;
  /** The tenant that owns it. */
  readonly ownerTenantId: string;
  /** True when it came from the lineage rather than the tenant's own rows. */
  readonly inherited: boolean;
}

/** The register. */
export interface DefinitionRegister {
  /** Create a definition with its first draft. */
  create<K extends DefinitionKind>(
    call: DefinitionCall & { readonly kind: K; readonly key: string; readonly spec: DefinitionSpec<K>; readonly owner?: string; readonly note?: string },
  ): Promise<DefinitionWithVersion<K>>;
  /**
   * Save a draft: the whole spec, or a JSON merge patch over the current draft (or over the live version, when no
   * draft is open, which opens one). `expectedRevision` refuses the save when someone else saved in between.
   */
  saveDraft<K extends DefinitionKind>(
    call: DefinitionCall & {
      readonly kind: K;
      readonly key: string;
      readonly spec?: DefinitionSpec<K>;
      readonly patch?: Readonly<Record<string, unknown>>;
      /** Start the draft from this version instead of the live one (only when no draft is open). */
      readonly from?: number;
      readonly expectedRevision?: number;
      readonly note?: string;
    },
  ): Promise<DefinitionWithVersion<K>>;
  /** Throw the open draft away (it stays in history as `discarded`). */
  discardDraft(call: DefinitionCall & { readonly kind: DefinitionKind; readonly key: string }): Promise<DefinitionRecord>;
  /** Every problem with a version (default: the open draft, else the live version), references included. */
  check(input: { readonly tenantId: string; readonly kind: DefinitionKind; readonly key: string; readonly version?: number }): Promise<DefinitionCheckReport>;
  /** Submit the open draft for review. */
  submit(call: DefinitionCall & { readonly kind: DefinitionKind; readonly key: string; readonly note?: string }): Promise<DefinitionWithVersion>;
  /** Publish the open draft (or the version in review): it becomes live and the previous live version is retired. */
  publish(call: DefinitionCall & { readonly kind: DefinitionKind; readonly key: string; readonly approvedBy?: readonly string[]; readonly note?: string }): Promise<DefinitionWithVersion>;
  /** Make an earlier version live again. The current live version becomes `rolled_back`. */
  rollback(call: DefinitionCall & { readonly kind: DefinitionKind; readonly key: string; readonly toVersion: number; readonly approvedBy?: readonly string[] }): Promise<DefinitionWithVersion>;
  /** Stop a live definition taking new work, keeping its live version. */
  pause(call: DefinitionCall & { readonly kind: DefinitionKind; readonly key: string }): Promise<DefinitionRecord>;
  /** Let a paused definition take work again. */
  resume(call: DefinitionCall & { readonly kind: DefinitionKind; readonly key: string }): Promise<DefinitionRecord>;
  /** Retire a definition: nothing of it runs. Roll back to one of its versions to bring it back. */
  retire(call: DefinitionCall & { readonly kind: DefinitionKind; readonly key: string; readonly approvedBy?: readonly string[] }): Promise<DefinitionRecord>;
  /** Remove a definition and its history for good. Needs approvals (two by default). */
  remove(call: DefinitionCall & { readonly kind: DefinitionKind; readonly key: string; readonly approvedBy?: readonly string[] }): Promise<void>;
  /** Copy a definition's live version (or latest) into a new definition, as a draft. */
  duplicate(call: DefinitionCall & { readonly kind: DefinitionKind; readonly key: string; readonly newKey: string; readonly name?: string }): Promise<DefinitionWithVersion>;
  get(tenantId: string, kind: DefinitionKind, key: string): Promise<{ readonly definition: DefinitionRecord; readonly versions: readonly DefinitionVersion[] } | null>;
  list(tenantId: string, filter?: DefinitionListFilter): Promise<DefinitionRecord[]>;
  /** The field-level difference between two versions. */
  diff(tenantId: string, kind: DefinitionKind, key: string, from: number, to: number): Promise<DefinitionDiffEntry[]>;
  /**
   * The version that runs for a tenant: its own live definition, else the nearest one in its lineage. `version`
   * asks for one exact published version (a pin), which may be an earlier one that is no longer live.
   * Paused and retired definitions do not resolve unless `includePaused` is set.
   */
  resolve<K extends DefinitionKind>(input: {
    readonly tenantId: string;
    readonly kind: K;
    readonly key: string;
    readonly version?: number;
    readonly includePaused?: boolean;
  }): Promise<ResolvedDefinition<K> | null>;
}

const PUBLISHABLE_PAST = new Set(['live', 'retired', 'rolled_back']);

/** Create a definition register over a store. */
export function createDefinitionRegister(opts: DefinitionRegisterOptions): DefinitionRegister {
  const clock = opts.clock ?? (() => new Date().toISOString());
  const newId = opts.idFactory ?? newUUIDv7;
  const lineageOf = async (tenantId: string): Promise<readonly string[]> => (opts.lineage ? (await opts.lineage(tenantId)).filter((t) => t !== tenantId) : []);

  async function policyFor(tenantId: string, kind: DefinitionKind) {
    const p = typeof opts.policy === 'function' ? await opts.policy(tenantId, kind) : opts.policy ?? {};
    return {
      approvals: { ...DEFAULT_DEFINITION_POLICY.approvals, ...(p.approvals ?? {}) },
      requireReview: p.requireReview ?? DEFAULT_DEFINITION_POLICY.requireReview,
    };
  }

  async function emit(event: Omit<DefinitionEvent, 'at'>): Promise<void> {
    if (!opts.onEvent) return;
    try {
      await opts.onEvent({ ...event, at: clock() });
    } catch {
      /* never load-bearing */
    }
  }

  function needCall(call: DefinitionCall): void {
    if (typeof call.tenantId !== 'string' || call.tenantId === '') throw new DefinitionError('no_tenant', 'A definition always belongs to a tenant: none was given.');
    if (!call.actor || typeof call.actor.id !== 'string' || call.actor.id === '') throw new DefinitionError('invalid', 'Every change needs the accountable person who made it.');
  }

  async function mustGet(store: DefinitionStore, tenantId: string, kind: DefinitionKind, key: string): Promise<DefinitionRecord> {
    const d = await store.getDefinition(tenantId, kind, key);
    if (!d) throw new DefinitionError('not_found', `There is no ${kind} ${key}.`);
    return d;
  }

  async function mustVersion(store: DefinitionStore, d: DefinitionRecord, version: number): Promise<DefinitionVersion> {
    const v = await store.getVersion(d.tenantId, d.id, version);
    if (!v) throw new DefinitionError('not_found', `${d.kind} ${d.key} has no version ${version}.`);
    return v;
  }

  /** Run in a transaction when the store has one. */
  function unit<T>(fn: (store: DefinitionStore) => Promise<T>): Promise<T> {
    return opts.store.transaction ? opts.store.transaction(fn) : fn(opts.store);
  }

  /** Write the definition (claiming its revision) and then any versions. */
  async function commit(store: DefinitionStore, before: DefinitionRecord, after: Omit<DefinitionRecord, 'revision' | 'updatedAt'>, versions: readonly DefinitionVersion[]): Promise<DefinitionRecord> {
    const next: DefinitionRecord = { ...after, updatedAt: clock(), revision: before.revision + 1 };
    if (!(await store.updateDefinition(next, before.revision))) {
      throw new DefinitionError('conflict', `${before.kind} ${before.key} was changed by someone else just now. Reload it and try again.`);
    }
    for (const v of versions) await store.putVersion(v);
    return next;
  }

  /** Distinct people, never counting anyone in `excluded` (the people who made the change). */
  function approvers(approvedBy: readonly string[] | undefined, excluded: readonly string[], plus: readonly string[] = []): string[] {
    const ex = new Set(excluded);
    return [...new Set([...(approvedBy ?? []), ...plus])].filter((p) => p !== '' && !ex.has(p));
  }

  async function needApprovals(tenantId: string, kind: DefinitionKind, change: GovernedChange, count: number, what: string): Promise<void> {
    const required = (await policyFor(tenantId, kind)).approvals[change];
    if (count < required) {
      throw new DefinitionError(
        'needs_approval',
        `${what} needs ${required} approval${required === 1 ? '' : 's'} from people other than the one who made the change; ${count === 0 ? 'none was' : `${count} ${count === 1 ? 'was' : 'were'}`} given.`,
      );
    }
  }

  async function referenceProblems(tenantId: string, kind: DefinitionKind, key: string, spec: AgentSpec | SkillSpec): Promise<DefinitionProblem[]> {
    const problems: DefinitionProblem[] = [];
    if (spec.prompt && opts.prompts) problems.push(...(await checkPromptBinding(spec.prompt, opts.prompts, tenantId)));
    if (kind !== 'agent') return problems;
    const agent = spec as AgentSpec;
    for (const [i, ref] of (agent.skills ?? []).entries()) {
      if (ref.enabled === false) continue;
      const r = await register.resolve({ tenantId, kind: 'skill', key: ref.skill, ...(ref.versionPin !== undefined ? { version: ref.versionPin } : {}) });
      if (!r) {
        problems.push({
          path: `/skills/${i}/skill`,
          message: ref.versionPin !== undefined ? `Skill ${ref.skill} has no published version ${ref.versionPin}.` : `Skill ${ref.skill} is not live.`,
          blocks: 'publish',
        });
      }
    }
    const workers = agent.workers ?? [];
    for (const [i, w] of workers.entries()) {
      if (w === key) {
        problems.push({ path: `/workers/${i}`, message: 'An agent cannot delegate to itself.', blocks: 'publish' });
        continue;
      }
      const r = await register.resolve({ tenantId, kind: 'agent', key: w });
      if (!r) problems.push({ path: `/workers/${i}`, message: `Agent ${w} is not live.`, blocks: 'publish' });
      else if (await reaches(tenantId, w, key, new Set())) problems.push({ path: `/workers/${i}`, message: `Agent ${w} already delegates back to ${key}, which would loop.`, blocks: 'publish' });
    }
    return problems;
  }

  /** Whether the live delegation graph from `from` reaches `target`. */
  async function reaches(tenantId: string, from: string, target: string, seen: Set<string>): Promise<boolean> {
    if (from === target) return true;
    if (seen.has(from) || seen.size > 64) return false;
    seen.add(from);
    const r = await register.resolve({ tenantId, kind: 'agent', key: from, includePaused: true });
    for (const w of (r?.spec as AgentSpec | undefined)?.workers ?? []) if (await reaches(tenantId, w, target, seen)) return true;
    return false;
  }

  async function allProblems(tenantId: string, d: DefinitionRecord, v: DefinitionVersion): Promise<DefinitionProblem[]> {
    const problems = [...validateSpec(d.kind, v.spec), ...(await referenceProblems(tenantId, d.kind, d.key, v.spec))];
    for (const check of opts.checks ?? []) {
      try {
        problems.push(...(await check({ tenantId, definition: d, version: v })));
      } catch (err) {
        problems.push({ path: '/', message: `A publish check failed to run: ${err instanceof Error ? err.message : String(err)}`, blocks: 'publish' });
      }
    }
    return problems;
  }

  function checkedSpec(kind: DefinitionKind, spec: unknown): AgentSpec | SkillSpec {
    const copy = plainCopy(spec);
    const bad = blocksSave(validateSpec(kind, copy));
    if (bad.length > 0) throw new DefinitionError('invalid', `The ${kind} cannot be saved: ${bad.map((b) => `${b.path} ${b.message}`).join(' ')}`, bad);
    return copy as AgentSpec | SkillSpec;
  }

  const sourceOf = (actor: DefinitionActor): DefinitionSource => actor.via ?? 'person';
  const editorsOf = (v: DefinitionVersion): string[] => [...new Set([v.author, ...(v.editors ?? [])])];

  const register: DefinitionRegister = {
    async create(call) {
      needCall(call);
      if (!isDefinitionKind(call.kind)) throw new DefinitionError('invalid', 'A definition is an agent or a skill.');
      if (!isDefinitionKey(call.key)) throw new DefinitionError('invalid', `${JSON.stringify(call.key)} is not a valid key: use lower-case letters, digits, dots, dashes and underscores, starting with a letter.`);
      const spec = checkedSpec(call.kind, call.spec);
      const now = clock();
      const definition: DefinitionRecord = {
        id: newId(), tenantId: call.tenantId, kind: call.kind, key: call.key, name: spec.name, description: spec.description ?? '',
        status: 'draft', liveVersion: null, draftVersion: 1, latestVersion: 1, owner: call.owner ?? call.actor.id,
        createdBy: call.actor.id, createdAt: now, updatedAt: now, revision: 1,
      };
      const version: DefinitionVersion = {
        id: newId(), definitionId: definition.id, tenantId: call.tenantId, kind: call.kind, key: call.key, version: 1, state: 'draft',
        spec, contentHash: contentHash(spec), basedOn: null, author: call.actor.id, editors: [call.actor.id], source: sourceOf(call.actor), diff: diffSpecs({}, spec),
        createdAt: now, updatedAt: now, submittedAt: null, publishedAt: null, publishedBy: null, approvedBy: [], note: call.note ?? null,
      };
      await unit(async (store) => {
        if (!(await store.insertDefinition(definition))) throw new DefinitionError('exists', `There is already a ${call.kind} ${call.key}.`);
        await store.putVersion(version);
      });
      await emit({ type: 'definition.created', tenantId: call.tenantId, kind: call.kind, key: call.key, version: 1, actor: call.actor });
      return { definition, version } as DefinitionWithVersion<never>;
    },

    async saveDraft(call) {
      needCall(call);
      if ((call.spec === undefined) === (call.patch === undefined)) throw new DefinitionError('invalid', 'Give either the whole spec or a patch, not both or neither.');
      const result = await unit(async (store) => {
        const d = await mustGet(store, call.tenantId, call.kind, call.key);
        if (call.expectedRevision !== undefined && call.expectedRevision !== d.revision) {
          throw new DefinitionError('conflict', `${d.kind} ${d.key} was changed by someone else since you opened it. Reload it and try again.`);
        }
        const now = clock();
        let draft: DefinitionVersion | null = d.draftVersion !== null ? await mustVersion(store, d, d.draftVersion) : null;
        let base: DefinitionVersion | null = null;
        if (draft === null) {
          const fromNo = call.from ?? d.liveVersion ?? d.latestVersion;
          base = await mustVersion(store, d, fromNo);
          if (base.state === 'discarded') throw new DefinitionError('bad_state', `Version ${fromNo} was discarded; start from another version.`);
        } else if (call.from !== undefined) {
          throw new DefinitionError('bad_state', `${d.kind} ${d.key} already has an open draft (version ${draft.version}); save over it or discard it first.`);
        }
        const current = (draft ?? base)!.spec;
        const spec = checkedSpec(d.kind, call.spec !== undefined ? call.spec : mergePatch(current, call.patch));
        const basedOnSpec = draft ? (draft.basedOn !== null ? (await mustVersion(store, d, draft.basedOn)).spec : {}) : base!.spec;
        const versionNo = draft ? draft.version : d.latestVersion + 1;
        const next: DefinitionVersion = {
          ...(draft ?? {
            id: newId(), definitionId: d.id, tenantId: d.tenantId, kind: d.kind, key: d.key, version: versionNo, basedOn: base!.version,
            createdAt: now, submittedAt: null, publishedAt: null, publishedBy: null,
          }),
          state: 'draft', // a change to a version in review sends it back to draft
          spec, contentHash: contentHash(spec), author: call.actor.id, editors: [...new Set([...(draft ? editorsOf(draft) : []), call.actor.id])],
          source: sourceOf(call.actor), diff: diffSpecs(basedOnSpec, spec),
          updatedAt: now, approvedBy: [], submittedAt: null, note: call.note ?? draft?.note ?? null,
        } as DefinitionVersion;
        const saved = await commit(store, d, { ...d, name: spec.name, description: spec.description ?? '', draftVersion: versionNo, latestVersion: Math.max(d.latestVersion, versionNo) }, [next]);
        return { definition: saved, version: next };
      });
      await emit({ type: 'draft.saved', tenantId: call.tenantId, kind: call.kind, key: call.key, version: result.version.version, actor: call.actor });
      return result as DefinitionWithVersion<never>;
    },

    async discardDraft(call) {
      needCall(call);
      const out = await unit(async (store) => {
        const d = await mustGet(store, call.tenantId, call.kind, call.key);
        if (d.draftVersion === null) throw new DefinitionError('no_draft', `${d.kind} ${d.key} has no open draft.`);
        if (d.liveVersion === null && d.status === 'draft') {
          throw new DefinitionError('bad_state', `${d.kind} ${d.key} has never been published, so its draft is all there is. Retire or remove it instead.`);
        }
        const v = await mustVersion(store, d, d.draftVersion);
        const live = d.liveVersion !== null ? await mustVersion(store, d, d.liveVersion) : null;
        return commit(store, d, { ...d, draftVersion: null, ...(live ? { name: live.spec.name, description: live.spec.description ?? '' } : {}) }, [{ ...v, state: 'discarded', updatedAt: clock() }]);
      });
      await emit({ type: 'draft.discarded', tenantId: call.tenantId, kind: call.kind, key: call.key, actor: call.actor });
      return out;
    },

    async check(input) {
      const d = await mustGet(opts.store, input.tenantId, input.kind, input.key);
      const no = input.version ?? d.draftVersion ?? d.liveVersion ?? d.latestVersion;
      const v = await mustVersion(opts.store, d, no);
      const problems = await allProblems(input.tenantId, d, v);
      return { ok: blocksPublish(problems).length === 0, version: no, problems };
    },

    async submit(call) {
      needCall(call);
      const out = await unit(async (store) => {
        const d = await mustGet(store, call.tenantId, call.kind, call.key);
        if (d.draftVersion === null) throw new DefinitionError('no_draft', `${d.kind} ${d.key} has no draft to submit.`);
        const v = await mustVersion(store, d, d.draftVersion);
        if (v.state !== 'draft') throw new DefinitionError('bad_state', `Version ${v.version} is already in review.`);
        const problems = blocksPublish(await allProblems(call.tenantId, d, v));
        if (problems.length > 0) throw new DefinitionError('not_ready', `Version ${v.version} is not ready for review: ${problems.map((p) => `${p.path} ${p.message}`).join(' ')}`, problems);
        const next: DefinitionVersion = { ...v, state: 'review', submittedAt: clock(), updatedAt: clock(), note: call.note ?? v.note };
        const saved = await commit(store, d, d, [next]);
        return { definition: saved, version: next };
      });
      await emit({ type: 'version.submitted', tenantId: call.tenantId, kind: call.kind, key: call.key, version: out.version.version, actor: call.actor });
      return out;
    },

    async publish(call) {
      needCall(call);
      const policy = await policyFor(call.tenantId, call.kind);
      const out = await unit(async (store) => {
        const d = await mustGet(store, call.tenantId, call.kind, call.key);
        if (d.draftVersion === null) throw new DefinitionError('no_draft', `${d.kind} ${d.key} has nothing to publish: open a draft first.`);
        const v = await mustVersion(store, d, d.draftVersion);
        if (policy.requireReview && v.state !== 'review') throw new DefinitionError('needs_review', `Version ${v.version} must be submitted for review before it is published.`);
        // The publisher counts as an approver unless they wrote any of it; nobody who wrote it can approve it.
        const approvedBy = approvers(call.approvedBy, editorsOf(v), [call.actor.id]);
        await needApprovals(call.tenantId, d.kind, 'publish', approvedBy.length, `Publishing ${d.kind} ${d.key}`);
        const problems = blocksPublish(await allProblems(call.tenantId, d, v));
        if (problems.length > 0) throw new DefinitionError('not_ready', `Version ${v.version} cannot be published yet: ${problems.map((p) => `${p.path} ${p.message}`).join(' ')}`, problems);
        const now = clock();
        const writes: DefinitionVersion[] = [];
        if (d.liveVersion !== null) writes.push({ ...(await mustVersion(store, d, d.liveVersion)), state: 'retired', updatedAt: now });
        const live: DefinitionVersion = { ...v, state: 'live', publishedAt: now, publishedBy: call.actor.id, approvedBy, updatedAt: now, note: call.note ?? v.note };
        writes.push(live);
        const saved = await commit(store, d, { ...d, status: d.status === 'paused' ? 'paused' : 'live', liveVersion: v.version, draftVersion: null, name: v.spec.name, description: v.spec.description ?? '' }, writes);
        return { definition: saved, version: live };
      });
      await emit({ type: 'version.published', tenantId: call.tenantId, kind: call.kind, key: call.key, version: out.version.version, actor: call.actor, approvedBy: out.version.approvedBy });
      return out;
    },

    async rollback(call) {
      needCall(call);
      const out = await unit(async (store) => {
        const d = await mustGet(store, call.tenantId, call.kind, call.key);
        if (call.toVersion === d.liveVersion) throw new DefinitionError('bad_state', `Version ${call.toVersion} is already live.`);
        const target = await mustVersion(store, d, call.toVersion);
        if (!PUBLISHABLE_PAST.has(target.state)) throw new DefinitionError('bad_state', `Version ${target.version} was never published (it is ${target.state}), so it cannot be a roll back target.`);
        const approvedBy = approvers(call.approvedBy, [call.actor.id]);
        await needApprovals(call.tenantId, d.kind, 'rollback', approvedBy.length, `Rolling back ${d.kind} ${d.key}`);
        const refs = blocksPublish(await referenceProblems(call.tenantId, d.kind, d.key, target.spec));
        if (refs.length > 0) throw new DefinitionError('not_ready', `Version ${target.version} can no longer run: ${refs.map((p) => `${p.path} ${p.message}`).join(' ')}`, refs);
        const now = clock();
        const writes: DefinitionVersion[] = [];
        if (d.liveVersion !== null) writes.push({ ...(await mustVersion(store, d, d.liveVersion)), state: 'rolled_back', updatedAt: now });
        const live: DefinitionVersion = { ...target, state: 'live', publishedAt: now, publishedBy: call.actor.id, approvedBy, updatedAt: now };
        writes.push(live);
        const status = d.status === 'paused' ? 'paused' : 'live';
        const draftOpen = d.draftVersion !== null;
        const saved = await commit(store, d, { ...d, status, liveVersion: target.version, ...(draftOpen ? {} : { name: target.spec.name, description: target.spec.description ?? '' }) }, writes);
        return { definition: saved, version: live };
      });
      await emit({ type: 'version.rolled_back', tenantId: call.tenantId, kind: call.kind, key: call.key, version: call.toVersion, actor: call.actor, approvedBy: out.version.approvedBy });
      return out;
    },

    async pause(call) {
      needCall(call);
      const out = await unit(async (store) => {
        const d = await mustGet(store, call.tenantId, call.kind, call.key);
        if (d.status !== 'live') throw new DefinitionError('bad_state', `${d.kind} ${d.key} isn’t live (${d.status}).`);
        return commit(store, d, { ...d, status: 'paused' }, []);
      });
      await emit({ type: 'definition.paused', tenantId: call.tenantId, kind: call.kind, key: call.key, actor: call.actor });
      return out;
    },

    async resume(call) {
      needCall(call);
      const out = await unit(async (store) => {
        const d = await mustGet(store, call.tenantId, call.kind, call.key);
        if (d.status !== 'paused') throw new DefinitionError('bad_state', `${d.kind} ${d.key} isn’t paused (${d.status}).`);
        return commit(store, d, { ...d, status: 'live' }, []);
      });
      await emit({ type: 'definition.resumed', tenantId: call.tenantId, kind: call.kind, key: call.key, actor: call.actor });
      return out;
    },

    async retire(call) {
      needCall(call);
      const out = await unit(async (store) => {
        const d = await mustGet(store, call.tenantId, call.kind, call.key);
        if (d.status === 'retired') throw new DefinitionError('bad_state', `${d.kind} ${d.key} is already retired.`);
        await needApprovals(call.tenantId, d.kind, 'retire', approvers(call.approvedBy, [call.actor.id]).length, `Retiring ${d.kind} ${d.key}`);
        const writes: DefinitionVersion[] = [];
        if (d.liveVersion !== null) writes.push({ ...(await mustVersion(store, d, d.liveVersion)), state: 'retired', updatedAt: clock() });
        return commit(store, d, { ...d, status: 'retired', liveVersion: null }, writes);
      });
      await emit({ type: 'definition.retired', tenantId: call.tenantId, kind: call.kind, key: call.key, actor: call.actor, approvedBy: approvers(call.approvedBy, [call.actor.id]) });
      return out;
    },

    async remove(call) {
      needCall(call);
      const approvedBy = approvers(call.approvedBy, [call.actor.id]);
      await unit(async (store) => {
        const d = await mustGet(store, call.tenantId, call.kind, call.key);
        await needApprovals(call.tenantId, d.kind, 'remove', approvedBy.length, `Removing ${d.kind} ${d.key} for good`);
        await store.deleteDefinition(call.tenantId, d.id);
      });
      await emit({ type: 'definition.removed', tenantId: call.tenantId, kind: call.kind, key: call.key, actor: call.actor, approvedBy });
    },

    async duplicate(call) {
      needCall(call);
      const d = await mustGet(opts.store, call.tenantId, call.kind, call.key);
      const v = await mustVersion(opts.store, d, d.liveVersion ?? d.draftVersion ?? d.latestVersion);
      const spec = { ...plainCopy(v.spec), ...(call.name ? { name: call.name } : {}) };
      const out = await register.create({ tenantId: call.tenantId, actor: call.actor, kind: call.kind, key: call.newKey, spec: spec as never, note: `Copied from ${call.key} v${v.version}` });
      await emit({ type: 'definition.duplicated', tenantId: call.tenantId, kind: call.kind, key: call.newKey, version: 1, actor: call.actor });
      return out;
    },

    async get(tenantId, kind, key) {
      const d = await opts.store.getDefinition(tenantId, kind, key);
      if (!d) return null;
      return { definition: d, versions: await opts.store.listVersions(tenantId, d.id) };
    },

    list(tenantId, filter) {
      return opts.store.listDefinitions(tenantId, filter);
    },

    async diff(tenantId, kind, key, from, to) {
      const d = await mustGet(opts.store, tenantId, kind, key);
      const [a, b] = await Promise.all([mustVersion(opts.store, d, from), mustVersion(opts.store, d, to)]);
      return diffSpecs(a.spec, b.spec);
    },

    async resolve(input) {
      const tenants = [input.tenantId, ...(await lineageOf(input.tenantId))];
      for (const [i, tenantId] of tenants.entries()) {
        const d = await opts.store.getDefinition(tenantId, input.kind, input.key);
        if (!d) continue;
        // A definition still being written (never published) lets the lineage's run meanwhile. A retired or paused
        // one shadows it: turning yours off never silently swaps in somebody else's.
        if (d.status === 'draft') continue;
        if (d.status === 'retired') return null;
        if (d.status === 'paused' && !input.includePaused) return null;
        const no = input.version ?? d.liveVersion;
        if (no === null) return null;
        const v = await opts.store.getVersion(tenantId, d.id, no);
        if (!v || !PUBLISHABLE_PAST.has(v.state)) return null;
        return { definition: d, version: v, spec: v.spec, ownerTenantId: tenantId, inherited: i > 0 } as ResolvedDefinition<never>;
      }
      return null;
    },
  };
  return register;
}
