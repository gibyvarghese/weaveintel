// SPDX-License-Identifier: MIT
/**
 * Governed actions as model tools and as an MCP manifest.
 *
 * Every guard has a negative here: the call it must refuse, and proof the dispatch path was not
 * reached. The positive paths prove the call reaches the dispatch path with the caller's own context,
 * the action and version the tool was built for, and nothing a model could change.
 */
import { describe, expect, it } from 'vitest';
import { weaveContext, type ExecutionContext } from '@weaveintel/core';
import { weaveMcpEndpoint, type McpHttpRequest } from '@weaveintel/mcp-server';
import { anthropicAdapter, openaiAdapter, googleAdapter, validate } from '../schema/index.js';
import {
  ACTION_TOOL_KIND,
  ACTION_TOOL_META_KEY,
  ActionToolConfigError,
  actionTool,
  actionToolName,
  actionTools,
  buildActionManifest,
  isProviderSafeToolName,
  planActionTools,
  type ActionCall,
  type ActionCatalogEntryLike,
  type ActionOutcome,
  type ActionToolRow,
} from './index.js';

type Rec = Record<string, unknown>;

const RECORD_UPDATE: ActionCatalogEntryLike = {
  descriptor: {
    name: 'sw.records.update',
    version: '1.4.0',
    providerKind: 'schemaweave',
    summary: 'Update a record.',
    inputSchema: {
      type: 'object',
      properties: { table: { type: 'string' }, id: { type: 'string' }, values: { type: 'object' } },
      required: ['table', 'id', 'values'],
    },
    outputSchema: { type: 'object', properties: { id: { type: 'string' } } },
  },
  overlay: {
    action: 'sw.records.update',
    riskTier: 'write',
    idempotencyClass: 'keyed',
    llmHint: 'Change field values on one record the caller may edit. Use after reading the record.',
    ui: { label: 'Update record' },
  },
};

const RECORD_UPDATE_OLD: ActionCatalogEntryLike = {
  descriptor: { ...RECORD_UPDATE.descriptor, version: '1.2.0', summary: 'Old update.' },
  overlay: { ...RECORD_UPDATE.overlay, llmHint: 'Old hint.' },
};

const RECORD_FIND: ActionCatalogEntryLike = {
  descriptor: {
    name: 'sw.records.find',
    version: '2.0.0',
    inputSchema: { type: 'object', properties: { table: { type: 'string' }, query: { type: 'string' } } },
  },
  overlay: { riskTier: 'read', idempotencyClass: 'idempotent', llmHint: 'Find records the caller may read.' },
};

const RECORD_DELETE: ActionCatalogEntryLike = {
  descriptor: { name: 'sw.records.delete', version: '1.0.0', summary: 'Delete a record.' },
  overlay: { riskTier: 'destructive', idempotencyClass: 'keyed', hitlPolicyRef: 'two-people', llmHint: 'Delete one record.' },
};

const NOTICE_SEND: ActionCatalogEntryLike = {
  descriptor: { name: 'app.notice.send', version: '1.0.0', inputSchema: { type: 'object', properties: { to: { type: 'string' } } } },
  overlay: { riskTier: 'external', idempotencyClass: 'keyed', hitlPolicyRef: 'none', llmHint: 'Send a notice to a person.' },
};

const CREDENTIAL_SET: ActionCatalogEntryLike = {
  descriptor: { name: 'app.credential.secret.set', version: '1.0.0', summary: 'Store a secret.' },
  overlay: { riskTier: 'write', idempotencyClass: 'keyed', llmHint: 'Store a secret for a connection.' },
};

const CHAT_STREAM: ActionCatalogEntryLike = {
  descriptor: { name: 'agent.chat.reply', version: '1.0.0', streaming: true, summary: 'Stream a reply.' },
  overlay: { riskTier: 'read', llmHint: 'Reply.' },
};

const NO_WORDS: ActionCatalogEntryLike = {
  descriptor: { name: 'app.mystery.run', version: '1.0.0' },
  overlay: { riskTier: 'write' },
};

const OLD_ACTION: ActionCatalogEntryLike = {
  descriptor: { name: 'app.legacy.run', version: '1.0.0', summary: 'Legacy.' },
  overlay: { riskTier: 'read', llmHint: 'Legacy.', deprecated: { since: '2.0.0', migrateTo: 'app.modern.run' } },
};

const CATALOGUE = [RECORD_UPDATE_OLD, RECORD_UPDATE, RECORD_FIND, RECORD_DELETE, NOTICE_SEND, CREDENTIAL_SET, CHAT_STREAM, NO_WORDS, OLD_ACTION];

function recorder(answer: (call: ActionCall) => ActionOutcome | Promise<ActionOutcome> = () => ({ ok: true, result: { id: 'r1' } })) {
  const calls: ActionCall[] = [];
  let n = 0;
  return {
    calls,
    dispatch: async (call: ActionCall) => {
      calls.push(call);
      return answer(call);
    },
    newCallId: () => `call-${++n}`,
  };
}

const caller = (): ExecutionContext => weaveContext({ tenantId: 't1', userId: 'u1' });

describe('provider-safe tool names', () => {
  it('turns dotted action names into names every provider accepts', () => {
    expect(actionToolName('sw.records.update')).toBe('sw_records_update');
    expect(actionToolName('app.billing.re-run')).toBe('app_billing_re-run');
    expect(actionToolName('1x.y')).toBe('a_1x_y');
    expect(actionToolName('_x.y')).toBe('a__x_y');
    for (const bad of ['sw.records.update', 'has space', '', 'é', '9lives', 'x'.repeat(65)]) {
      expect(isProviderSafeToolName(bad)).toBe(false);
    }
  });

  it('cuts long names to 64 characters and keeps two long names apart', () => {
    const a = actionToolName(`app.${'very.'.repeat(20)}one`);
    const b = actionToolName(`app.${'very.'.repeat(20)}two`);
    expect(a.length).toBeLessThanOrEqual(64);
    expect(b.length).toBeLessThanOrEqual(64);
    expect(a).not.toBe(b);
    expect(isProviderSafeToolName(a)).toBe(true);
    expect(actionToolName(`app.${'very.'.repeat(20)}one`)).toBe(a); // stable
  });

  it('refuses an empty action name', () => {
    expect(() => actionToolName('')).toThrow(TypeError);
  });

  it('every built tool passes the Anthropic, OpenAI and Gemini name checks', () => {
    const { dispatch } = recorder();
    const { tools } = actionTools(CATALOGUE, { dispatch });
    const defs = tools.map((t) => ({ name: t.schema.name, description: t.schema.description, parameters: t.schema.parameters }));
    expect(defs.length).toBeGreaterThan(0);
    for (const adapter of [anthropicAdapter, openaiAdapter, googleAdapter]) {
      expect(validate(defs, adapter).filter((i) => i.code === 'name_invalid')).toEqual([]);
    }
    expect(defs.every((d) => !d.name.includes('.'))).toBe(true);
  });
});

describe('actionTool: one governed action as one tool', () => {
  it('takes its schema from the descriptor and its description from the model hint', () => {
    const { dispatch } = recorder();
    const tool = actionTool(RECORD_UPDATE, { dispatch });
    expect(tool.schema.name).toBe('sw_records_update');
    expect(tool.schema.description).toBe(RECORD_UPDATE.overlay.llmHint);
    expect(tool.schema.parameters).toEqual(RECORD_UPDATE.descriptor.inputSchema);
    expect(tool.schema.returns).toEqual(RECORD_UPDATE.descriptor.outputSchema);
    expect(tool.schema.riskLevel).toBe('write');
    expect(tool.schema.requiresApproval).toBe(false);
    expect(tool.schema.tags).toEqual([ACTION_TOOL_KIND, 'action:sw.records.update', 'tier:write', 'namespace:sw']);
  });

  it('says when an approval may be asked for, and maps every tier to a risk level', () => {
    const { dispatch } = recorder();
    const del = actionTool(RECORD_DELETE, { dispatch });
    expect(del.schema.requiresApproval).toBe(true);
    expect(del.schema.riskLevel).toBe('destructive');
    expect(del.schema.description).toMatch(/approve/);
    expect(del.schema.parameters).toEqual({ type: 'object', properties: {} });
    expect(actionTool(RECORD_FIND, { dispatch }).schema.riskLevel).toBe('read-only');
    expect(actionTool(NOTICE_SEND, { dispatch }).schema.riskLevel).toBe('external-side-effect');
  });

  it('dispatches the fixed action and version with the caller context untouched', async () => {
    const rec = recorder();
    const tool = actionTool(RECORD_UPDATE, { dispatch: rec.dispatch, newCallId: rec.newCallId });
    const ctx = caller();
    // Identity-looking keys in the arguments are only params: they never change who is calling.
    const out = await tool.invoke(ctx, {
      name: 'sw_records_update',
      arguments: { table: 'incident', id: 'r1', values: { state: 'closed' }, tenantId: 't2', userId: 'admin' },
    });
    expect(out.isError).toBeUndefined();
    expect(JSON.parse(out.content)).toEqual({ id: 'r1' });
    expect(rec.calls).toHaveLength(1);
    const call = rec.calls[0]!;
    expect(call.ctx).toBe(ctx);
    expect(call.ctx.tenantId).toBe('t1');
    expect(call.ctx.userId).toBe('u1');
    expect(call.action).toBe('sw.records.update');
    expect(call.actionVersion).toBe('1.4.0');
    expect(call.surface).toBe('internal');
    expect(call.callId).toBe('call-1');
    expect(call.toolName).toBe('sw_records_update');
    expect(Object.isFrozen(call.params)).toBe(true);
    expect(out.metadata).toMatchObject({ kind: 'action', action: 'sw.records.update', actionVersion: '1.4.0' });
  });

  it('refuses a call with no caller and never reaches the dispatch path', async () => {
    const rec = recorder();
    const tool = actionTool(RECORD_UPDATE, { dispatch: rec.dispatch });
    const out = await tool.invoke(weaveContext({ userId: 'u1' }), { name: 'x', arguments: {} });
    expect(out.isError).toBe(true);
    expect(out.content).toMatch(/^NO_CALLER/);
    expect(rec.calls).toHaveLength(0);
  });

  it('a hasCaller that throws counts as no caller', async () => {
    const rec = recorder();
    const tool = actionTool(RECORD_UPDATE, {
      dispatch: rec.dispatch,
      hasCaller: () => {
        throw new Error('boom');
      },
    });
    const out = await tool.invoke(caller(), { name: 'x', arguments: {} });
    expect(out.content).toMatch(/^NO_CALLER/);
    expect(rec.calls).toHaveLength(0);
  });

  it('refuses arguments that are not a JSON object, and a cancelled call', async () => {
    const rec = recorder();
    const tool = actionTool(RECORD_UPDATE, { dispatch: rec.dispatch });
    for (const args of [[1, 2], 'text', null, new Date()]) {
      const out = await tool.invoke(caller(), { name: 'x', arguments: args as never });
      if (args === null) continue; // null means "no arguments" and is treated as {}
      expect(out.content).toMatch(/^INVALID_PARAMS/);
    }
    const ac = new AbortController();
    ac.abort();
    const out = await tool.invoke(weaveContext({ tenantId: 't1', signal: ac.signal }), { name: 'x', arguments: {} });
    expect(out.content).toMatch(/^CANCELLED/);
    expect(rec.calls).toHaveLength(1); // only the null-arguments call ran
  });

  it('passes a refusal from the spine back as a tool error the model can read', async () => {
    const rec = recorder(() => ({ ok: false, code: 'FORBIDDEN', message: 'You may not edit this record.', details: { field: 'state' } }));
    const tool = actionTool(RECORD_UPDATE, { dispatch: rec.dispatch });
    const out = await tool.invoke(caller(), { name: 'x', arguments: {} });
    expect(out.isError).toBe(true);
    expect(out.content).toBe('FORBIDDEN: You may not edit this record.');
    expect(out.metadata).toMatchObject({ refusal: 'FORBIDDEN', details: { field: 'state' } });
  });

  it('never throws when the dispatch path throws or answers nothing', async () => {
    const throws = actionTool(RECORD_UPDATE, {
      dispatch: async () => {
        throw new Error('database away');
      },
    });
    const a = await throws.invoke(caller(), { name: 'x', arguments: {} });
    expect(a).toMatchObject({ isError: true, content: 'DISPATCH_FAILED: database away' });
    const empty = actionTool(RECORD_UPDATE, { dispatch: async () => undefined as never });
    expect((await empty.invoke(caller(), { name: 'x', arguments: {} })).content).toMatch(/^DISPATCH_FAILED/);
  });

  it('says when an action is held for approval, and cuts a long result', async () => {
    const held = actionTool(RECORD_DELETE, { dispatch: async () => ({ ok: true, status: 'held', result: { approval: 'ap1' } }) });
    const out = await held.invoke(caller(), { name: 'x', arguments: {} });
    expect(out.content).toBe('held: {"approval":"ap1"}');
    expect(out.metadata).toMatchObject({ status: 'held' });
    const long = actionTool(RECORD_FIND, { dispatch: async () => ({ ok: true, result: 'x'.repeat(50) }), maxResultChars: 10 });
    expect((await long.invoke(caller(), { name: 'x', arguments: {} })).content).toBe(`${'x'.repeat(10)}\n[cut at 10 characters]`);
  });

  it('throws a config error for an entry that cannot be a tool', () => {
    const { dispatch } = recorder();
    expect(() => actionTool(CHAT_STREAM, { dispatch })).toThrow(ActionToolConfigError);
    expect(() => actionTool(NO_WORDS, { dispatch })).toThrow(/model-facing description/);
    expect(() => actionTool(RECORD_UPDATE, {} as never)).toThrow(ActionToolConfigError);
    expect(() =>
      actionTool({ ...RECORD_FIND, descriptor: { ...RECORD_FIND.descriptor, inputSchema: { type: 'string' } } }, { dispatch }),
    ).toThrow(/type "string"/);
    expect(() =>
      actionTool({ ...RECORD_FIND, overlay: { riskTier: 'toString' as never, llmHint: 'x' } }, { dispatch }),
    ).toThrow(/risk tier/);
  });
});

describe('actionTools and rows: the catalogue as data', () => {
  it('offers the highest version of each action and skips what cannot be a tool, saying why', () => {
    const { dispatch } = recorder();
    const { tools, skipped } = actionTools(CATALOGUE, { dispatch });
    const names = tools.map((t) => t.schema.name).sort();
    expect(names).toEqual(['app_credential_secret_set', 'app_notice_send', 'sw_records_delete', 'sw_records_find', 'sw_records_update']);
    expect(tools.find((t) => t.schema.name === 'sw_records_update')!.schema.description).toBe(RECORD_UPDATE.overlay.llmHint);
    const why = Object.fromEntries(skipped.map((s) => [s.action, s.reason]));
    expect(why['agent.chat.reply']).toMatch(/streams/);
    expect(why['app.mystery.run']).toMatch(/description/);
    expect(why['app.legacy.run']).toMatch(/deprecated/);
  });

  it('offers a deprecated action only when asked, and says what replaces it', () => {
    const { dispatch } = recorder();
    const { tools } = actionTools([OLD_ACTION], { dispatch, includeDeprecated: true });
    expect(tools[0]!.schema.description).toMatch(/use app\.modern\.run instead/);
  });

  it('a row renames, rewrites, pins a range or switches off; select "rows" offers only rows', async () => {
    const rec = recorder();
    const rows: ActionToolRow[] = [
      { kind: 'action', action: 'sw.records.update', name: 'record_update', description: 'Edit a record.', actionVersion: '^1' },
      { kind: 'action', action: 'sw.records.delete', enabled: false },
      { kind: 'action', action: 'sw.records.find' },
      { kind: 'action', action: 'app.missing.action' },
      { kind: 'action', action: 'sw.records.find', name: 'second_row' },
    ];
    const { tools, skipped } = actionTools(CATALOGUE, { dispatch: rec.dispatch, rows, select: 'rows' });
    expect(tools.map((t) => t.schema.name)).toEqual(['sw_records_find', 'record_update']);
    const update = tools.find((t) => t.schema.name === 'record_update')!;
    expect(update.schema.description).toBe('Edit a record.');
    await update.invoke(caller(), { name: 'record_update', arguments: {} });
    expect(rec.calls[0]).toMatchObject({ action: 'sw.records.update', actionVersion: '^1' });
    const why = skipped.map((s) => `${s.action}: ${s.reason}`);
    expect(why).toContain('sw.records.delete: the row switches the tool off');
    expect(why).toContain('app.missing.action: the row names an action the catalogue does not have');
    expect(why).toContain('sw.records.find: a second row for the same action was ignored');
  });

  it('refuses a row name no provider accepts (a dotted name), and a name clash', () => {
    const { dispatch } = recorder();
    const dotted = actionTools([RECORD_FIND], { dispatch, rows: [{ kind: 'action', action: 'sw.records.find', name: 'sw.records.find' }] });
    expect(dotted.tools).toHaveLength(0);
    expect(dotted.skipped[0]!.reason).toMatch(/not accepted by every model provider/);

    const twin: ActionCatalogEntryLike = { descriptor: { name: 'sw.records_find', version: '1.0.0', summary: 'Twin.' }, overlay: { riskTier: 'read', llmHint: 'Twin.' } };
    const clash = planActionTools([RECORD_FIND, twin]);
    expect(clash.bindings.map((b) => b.action)).toEqual(['sw.records.find']);
    expect(clash.skipped[0]!.reason).toMatch(/already used by "sw.records.find"/);
  });
});

describe('buildActionManifest: the MCP door from the same catalogue', () => {
  const scopes = {
    read: ['actions.read'],
    write: ['actions.read', 'actions.write'],
    destructive: ['actions.write', 'actions.delete'],
    external: ['actions.write', 'actions.send'],
  } as const;

  it('gives every tool its tier scopes, adds row scopes, and keeps never-exposed actions off', () => {
    const { dispatch } = recorder();
    const m = buildActionManifest(CATALOGUE, {
      dispatch,
      scopes,
      neverExpose: ['app.credential'],
      rows: [
        { kind: 'action', action: 'sw.records.find', scopes: ['records.incident'] },
        { kind: 'action', action: 'app.notice.send', exposed: false },
      ],
    });
    const by = Object.fromEntries(m.entries.map((e) => [e.action, e]));
    expect(Object.keys(by).sort()).toEqual(['sw.records.delete', 'sw.records.find', 'sw.records.update']);
    expect(by['sw.records.find']!.scopes).toEqual(['actions.read', 'records.incident']);
    expect(by['sw.records.delete']!.scopes).toEqual(['actions.write', 'actions.delete']);
    const why = Object.fromEntries(m.skipped.map((s) => [s.action, s.reason]));
    expect(why['app.credential.secret.set']).toMatch(/never exposed/);
    expect(why['app.notice.send']).toMatch(/off the MCP door/);
    expect(m.endpointTools).toHaveLength(3);
  });

  it('a row can only add scopes: an empty row list never opens a destructive action', () => {
    const { dispatch } = recorder();
    const m = buildActionManifest([RECORD_DELETE], { dispatch, scopes, rows: [{ kind: 'action', action: 'sw.records.delete', scopes: [] }] });
    expect(m.entries[0]!.scopes).toEqual(['actions.write', 'actions.delete']);
    expect(m.visibleTo([]).tools).toEqual([]);
  });

  it('shows each token only the tools its scopes cover, with the hash of that list', () => {
    const { dispatch } = recorder();
    const m = buildActionManifest(CATALOGUE, { dispatch, scopes, neverExpose: ['app.credential'] });
    const reader = m.visibleTo(['actions.read']);
    expect(reader.tools.map((t) => t.name)).toEqual(['sw_records_find']);
    const writer = m.visibleTo(['actions.read', 'actions.write']);
    expect(writer.tools.map((t) => t.name).sort()).toEqual(['sw_records_find', 'sw_records_update']);
    expect(reader.hash).not.toBe(writer.hash);
    expect(m.visibleTo(['actions.read', 'actions.write', 'actions.delete', 'actions.send']).hash).toBe(m.hash);
  });

  it('describes each tool for MCP clients: title, annotations, output schema, action meta', () => {
    const { dispatch } = recorder();
    const m = buildActionManifest(CATALOGUE, { dispatch, scopes });
    const tool = (name: string) => m.entries.find((e) => e.toolName === name)!.tool;
    expect(tool('sw_records_update')).toMatchObject({
      title: 'Update record',
      outputSchema: RECORD_UPDATE.descriptor.outputSchema,
      annotations: { title: 'Update record', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { [ACTION_TOOL_META_KEY]: { action: 'sw.records.update', version: '1.4.0', riskTier: 'write' } },
    });
    expect(tool('sw_records_find').annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true });
    expect(tool('sw_records_delete').annotations).toMatchObject({ destructiveHint: true });
    expect(tool('app_notice_send').annotations).toMatchObject({ openWorldHint: true });
  });

  it('refuses a scope policy that leaves a tier out or names a bad scope', () => {
    const { dispatch } = recorder();
    expect(() => buildActionManifest(CATALOGUE, { dispatch, scopes: { read: [], write: [], destructive: [] } as never })).toThrow(/"external"/);
    expect(() => buildActionManifest(CATALOGUE, { dispatch, scopes: { ...scopes, read: ['two words'] } })).toThrow(ActionToolConfigError);
    expect(() => buildActionManifest(CATALOGUE, { scopes } as never)).toThrow(/dispatch/);
  });

  it('skips a tool whose row names a bad scope, and accepts a scope function', () => {
    const { dispatch } = recorder();
    const bad = buildActionManifest([RECORD_FIND], { dispatch, scopes, rows: [{ kind: 'action', action: 'sw.records.find', scopes: ['bad scope'] }] });
    expect(bad.entries).toHaveLength(0);
    expect(bad.skipped[0]!.reason).toMatch(/not valid OAuth scopes/);
    const fn = buildActionManifest([RECORD_FIND, RECORD_UPDATE], { dispatch, scopes: (e) => [`ns.${e.descriptor.name.split('.')[0]}`] });
    expect(fn.entries.map((e) => e.scopes)).toEqual([['ns.sw'], ['ns.sw']]);
  });
});

describe('the manifest served by weaveMcpEndpoint', () => {
  const scopes = { read: ['actions.read'], write: ['actions.write'], destructive: ['actions.write', 'actions.delete'], external: ['actions.send'] };

  function door(answer?: (call: ActionCall) => ActionOutcome) {
    const rec = recorder(answer);
    const manifest = buildActionManifest([RECORD_FIND, RECORD_UPDATE, RECORD_DELETE], { dispatch: rec.dispatch, scopes });
    const endpoint = weaveMcpEndpoint({
      serverInfo: { name: 'actions', version: '1.0.0' },
      // Who is calling comes only from what the host verified (authInfo), never from the params.
      contextFactory: (request) => {
        const user = (request.authInfo?.extra as Rec | undefined)?.['user'];
        if (typeof user !== 'string') throw new Error('no verified caller');
        return weaveContext({ userId: user, tenantId: 't1', signal: request.signal });
      },
      tools: manifest.endpointTools,
    });
    const post = (body: Rec, granted: string[], user = 'u1') =>
      endpoint.handle({
        method: 'POST',
        headers: { 'content-type': 'application/json', 'mcp-protocol-version': '2025-11-25' },
        body: { jsonrpc: '2.0', id: 1, ...body },
        authInfo: { token: 'tok', clientId: 'client-1', scopes: granted, extra: { user } },
      } satisfies McpHttpRequest);
    return { rec, manifest, post };
  }

  it('lists only the tools the token has scopes for', async () => {
    const { post, manifest } = door();
    const r = await post({ method: 'tools/list' }, ['actions.read']);
    const listed = (r.body as { result: { tools: Array<{ name: string }>; _meta?: Rec } }).result;
    expect(listed.tools.map((t) => t.name)).toEqual(['sw_records_find']);
    expect(listed._meta).toMatchObject({ 'io.weaveintel/manifest': { hash: manifest.visibleTo(['actions.read']).hash } });
  });

  it('answers a call without the scope with the step-up challenge, and nothing is dispatched', async () => {
    const { post, rec } = door();
    const r = await post({ method: 'tools/call', params: { name: 'sw_records_update', arguments: { id: 'r1' } } }, ['actions.read']);
    expect(r.status).toBe(403);
    expect(r.headers['www-authenticate']).toMatch(/insufficient_scope/);
    expect(rec.calls).toHaveLength(0);
  });

  it('runs an allowed call through the dispatch path as the verified caller, on the mcp surface', async () => {
    const { post, rec } = door();
    const r = await post({ method: 'tools/call', params: { name: 'sw_records_update', arguments: { id: 'r1', userId: 'admin' } } }, ['actions.write'], 'u7');
    expect(r.status).toBe(200);
    const res = (r.body as { result: Rec }).result;
    expect(res['structuredContent']).toEqual({ id: 'r1' });
    expect(res['_meta']).toMatchObject({ [ACTION_TOOL_META_KEY]: { kind: 'action', action: 'sw.records.update', version: '1.4.0' } });
    expect(rec.calls).toHaveLength(1);
    expect(rec.calls[0]!.surface).toBe('mcp');
    expect(rec.calls[0]!.ctx.userId).toBe('u7');
    expect(rec.calls[0]!.params).toEqual({ id: 'r1', userId: 'admin' });
  });

  it('passes the spine refusal back as a tool error, not a protocol error', async () => {
    const { post } = door(() => ({ ok: false, code: 'FORBIDDEN', message: 'Not your record.' }));
    const r = await post({ method: 'tools/call', params: { name: 'sw_records_find', arguments: {} } }, ['actions.read']);
    expect(r.status).toBe(200);
    const res = (r.body as { result: Rec }).result;
    expect(res['isError']).toBe(true);
    expect(res['content']).toEqual([{ type: 'text', text: 'FORBIDDEN: Not your record.' }]);
    expect(res['_meta']).toMatchObject({ [ACTION_TOOL_META_KEY]: { refusal: 'FORBIDDEN' } });
    expect(res['structuredContent']).toBeUndefined();
  });
});
