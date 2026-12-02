// SPDX-License-Identifier: MIT
/**
 * The register as model tools, so an assistant can read definitions and write drafts from a description or a document.
 *
 * The assistant works for a person: the tools act for the caller in the execution context (`ctx.tenantId`, `ctx.userId`),
 * record the change as made by that person `via: 'assistant'`, and refuse without a caller. They can create and change
 * drafts, check them and read their history. They cannot publish, roll back, retire or remove: those stay with
 * people, on the host's own buttons (which call the register directly).
 *
 * A failure is returned to the model as a tool error with a plain sentence (and the problems, for a spec that does
 * not validate), never thrown, so the model can correct its draft and try again.
 */
import type { ExecutionContext, Tool, ToolOutput } from '@weaveintel/core';
import { DefinitionError, DEFINITION_KINDS, type DefinitionActor, type DefinitionKind } from './types.js';
import type { DefinitionRegister } from './register.js';

export interface DefinitionToolsOptions {
  readonly register: DefinitionRegister;
  /** Who is acting. Default: the context’s user, via the assistant. Return null to refuse. */
  readonly actorOf?: (ctx: ExecutionContext) => DefinitionActor | null;
  /** Tool name prefix. Default `definition`. Names use underscores (no dots: several model APIs reject them). */
  readonly prefix?: string;
}

const kindProp = { type: 'string', enum: [...DEFINITION_KINDS], description: 'agent or skill' } as const;
const keyProp = { type: 'string', description: 'The definition key: lower case, e.g. classify_incident.' } as const;

const SPEC_HELP =
  'A skill spec: { name, description (what it decides and when, for a model), kind (classifier|recommender|generator|summariser|scorer|retriever|extractor|detector), ' +
  'table?, inputs? [field paths], outputs? [{ field, type?, choices?, minConfidence? }], instructions?, prompt? { prompt, version?, variables? }, tools? [names], examples?, tests? }. ' +
  'An agent spec: { name, description, mode (supervisor|worker|background), instructions?, prompt?, skills? [{ skill, versionPin?, enabled? }], ' +
  'tools? [{ tool, permission: read|propose|act }], workers? [agent keys, supervisor only], autonomy? { default?, actions?, minConfidence? }, budget?, guardrails?, triggers?, channels? }. ' +
  'Never put a model id in a definition: use model.routing (balanced|quality|cost|local-first) or model.tier.';

const ok = (value: unknown): ToolOutput => ({ content: JSON.stringify(value) });
const fail = (message: string, extra: Record<string, unknown> = {}): ToolOutput => ({ content: JSON.stringify({ error: message, ...extra }), isError: true });

function str(args: Record<string, unknown>, name: string): string | undefined {
  const v = args[name];
  return typeof v === 'string' && v !== '' ? v : undefined;
}

/** The definition tools: list, read, draft, check and versions. */
export function definitionTools(opts: DefinitionToolsOptions): Tool[] {
  const prefix = opts.prefix ?? 'definition';
  const actorOf = opts.actorOf ?? ((ctx: ExecutionContext) => (ctx.userId ? { id: ctx.userId, via: 'assistant' as const } : null));
  const reg = opts.register;

  function caller(ctx: ExecutionContext): { tenantId: string; actor: DefinitionActor } | ToolOutput {
    const actor = actorOf(ctx);
    if (!ctx.tenantId || !actor) return fail('There is no signed-in person and workspace for this call, so nothing was read or changed.');
    return { tenantId: ctx.tenantId, actor };
  }
  const isOut = (v: unknown): v is ToolOutput => typeof v === 'object' && v !== null && 'content' in v;
  const kindOf = (args: Record<string, unknown>): DefinitionKind | undefined => {
    const k = args['kind'];
    return k === 'agent' || k === 'skill' ? k : undefined;
  };

  async function guarded(fn: () => Promise<ToolOutput>): Promise<ToolOutput> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof DefinitionError) return fail(err.message, { code: err.code, ...(err.problems.length > 0 ? { problems: err.problems } : {}) });
      return fail('The register could not complete this call.');
    }
  }

  const tools: Tool[] = [
    {
      schema: {
        name: `${prefix}_list`,
        description: 'List the agents and skills defined in this workspace, with their status and live version. Use it to find a key before reading or changing a definition.',
        parameters: { type: 'object', properties: { kind: kindProp, status: { type: 'string', enum: ['draft', 'live', 'paused', 'retired'] } }, additionalProperties: false },
        riskLevel: 'read-only',
        tags: ['definitions'],
      },
      async invoke(ctx, input) {
        const c = caller(ctx);
        if (isOut(c)) return c;
        const kind = kindOf(input.arguments);
        const status = str(input.arguments, 'status') as 'draft' | 'live' | 'paused' | 'retired' | undefined;
        return guarded(async () => {
          const rows = await reg.list(c.tenantId, { ...(kind ? { kind } : {}), ...(status ? { status } : {}) });
          return ok(rows.map((d) => ({ kind: d.kind, key: d.key, name: d.name, description: d.description, status: d.status, liveVersion: d.liveVersion, draftVersion: d.draftVersion })));
        });
      },
    },
    {
      schema: {
        name: `${prefix}_read`,
        description: 'Read one agent or skill: its definition row and the content of one version (default: the open draft, else the live version), with revision for a later save.',
        parameters: { type: 'object', properties: { kind: kindProp, key: keyProp, version: { type: 'integer', minimum: 1 } }, required: ['kind', 'key'], additionalProperties: false },
        riskLevel: 'read-only',
        tags: ['definitions'],
      },
      async invoke(ctx, input) {
        const c = caller(ctx);
        if (isOut(c)) return c;
        const kind = kindOf(input.arguments);
        const key = str(input.arguments, 'key');
        if (!kind || !key) return fail('Give kind (agent or skill) and key.');
        return guarded(async () => {
          const got = await reg.get(c.tenantId, kind, key);
          if (!got) return fail(`There is no ${kind} ${key}.`);
          const want = typeof input.arguments['version'] === 'number' ? input.arguments['version'] : got.definition.draftVersion ?? got.definition.liveVersion ?? got.definition.latestVersion;
          const v = got.versions.find((x) => x.version === want);
          if (!v) return fail(`${kind} ${key} has no version ${want}.`);
          return ok({ definition: got.definition, version: { version: v.version, state: v.state, spec: v.spec, author: v.author, source: v.source, note: v.note } });
        });
      },
    },
    {
      schema: {
        name: `${prefix}_draft`,
        description:
          'Create an agent or skill, or change its draft. Give `spec` (the whole content) or `patch` (a JSON merge patch over the current draft or live version: objects merge, null removes a key, lists are replaced). ' +
          'Saves a draft only: a person publishes it. Returns the version saved and any problems still stopping a publish. ' +
          SPEC_HELP,
        parameters: {
          type: 'object',
          properties: {
            kind: kindProp,
            key: keyProp,
            spec: { type: 'object', description: 'The whole content.' },
            patch: { type: 'object', description: 'A JSON merge patch over the current content.' },
            expectedRevision: { type: 'integer', description: 'The revision you read; the save is refused if someone saved since.' },
            note: { type: 'string', description: 'Why this changed, in one sentence.' },
          },
          required: ['kind', 'key'],
          additionalProperties: false,
        },
        riskLevel: 'write',
        tags: ['definitions'],
      },
      async invoke(ctx, input) {
        const c = caller(ctx);
        if (isOut(c)) return c;
        const a = input.arguments;
        const kind = kindOf(a);
        const key = str(a, 'key');
        if (!kind || !key) return fail('Give kind (agent or skill) and key.');
        const spec = a['spec'];
        const patch = a['patch'];
        const note = str(a, 'note');
        const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
        return guarded(async () => {
          const existing = await reg.get(c.tenantId, kind, key);
          let saved;
          if (!existing) {
            if (!isObj(spec)) return fail(`There is no ${kind} ${key} yet: give the whole spec to create it.`);
            saved = await reg.create({ ...c, kind, key, spec: spec as never, ...(note ? { note } : {}) });
          } else {
            if (isObj(spec) === isObj(patch)) return fail('Give either spec or patch.');
            saved = await reg.saveDraft({
              ...c, kind, key,
              ...(isObj(spec) ? { spec: spec as never } : { patch: patch as Record<string, unknown> }),
              ...(typeof a['expectedRevision'] === 'number' ? { expectedRevision: a['expectedRevision'] } : {}),
              ...(note ? { note } : {}),
            });
          }
          const report = await reg.check({ tenantId: c.tenantId, kind, key, version: saved.version.version });
          return ok({ saved: { kind, key, version: saved.version.version, state: saved.version.state, revision: saved.definition.revision }, readyToPublish: report.ok, problems: report.problems });
        });
      },
    },
    {
      schema: {
        name: `${prefix}_check`,
        description: 'Check an agent or skill version (default: the open draft) for everything that would stop it being published: missing fields, skills or workers that are not live, prompt variables left unbound.',
        parameters: { type: 'object', properties: { kind: kindProp, key: keyProp, version: { type: 'integer', minimum: 1 } }, required: ['kind', 'key'], additionalProperties: false },
        riskLevel: 'read-only',
        tags: ['definitions'],
      },
      async invoke(ctx, input) {
        const c = caller(ctx);
        if (isOut(c)) return c;
        const kind = kindOf(input.arguments);
        const key = str(input.arguments, 'key');
        if (!kind || !key) return fail('Give kind (agent or skill) and key.');
        const version = typeof input.arguments['version'] === 'number' ? input.arguments['version'] : undefined;
        return guarded(async () => ok(await reg.check({ tenantId: c.tenantId, kind, key, ...(version !== undefined ? { version } : {}) })));
      },
    },
    {
      schema: {
        name: `${prefix}_versions`,
        description: 'The version history of an agent or skill: each version, its state, who wrote and approved it, and what changed from the version before it.',
        parameters: { type: 'object', properties: { kind: kindProp, key: keyProp }, required: ['kind', 'key'], additionalProperties: false },
        riskLevel: 'read-only',
        tags: ['definitions'],
      },
      async invoke(ctx, input) {
        const c = caller(ctx);
        if (isOut(c)) return c;
        const kind = kindOf(input.arguments);
        const key = str(input.arguments, 'key');
        if (!kind || !key) return fail('Give kind (agent or skill) and key.');
        return guarded(async () => {
          const got = await reg.get(c.tenantId, kind, key);
          if (!got) return fail(`There is no ${kind} ${key}.`);
          return ok(got.versions.map((v) => ({ version: v.version, state: v.state, basedOn: v.basedOn, author: v.author, source: v.source, approvedBy: v.approvedBy, publishedAt: v.publishedAt, note: v.note, changes: v.diff.map((d) => `${d.op} ${d.path}`) })));
        });
      },
    },
  ];
  return tools;
}
