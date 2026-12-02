/**
 * @weaveintel/a2a — Agent-to-Agent protocol implementation
 *
 * Phase 2 changes from Phase 1:
 *   - Wire format: JSON-RPC 2.0 over a single endpoint (all methods POST to agentUrl)
 *   - All methods use `makeRpcRequest()` and `parseRpcResponse()` from jsonrpc.ts
 *   - `streamMessage()` sends `SendStreamingMessage` with `Accept: text/event-stream`
 *     and parses `A2AStreamEvent` directly from each SSE `data:` line
 *   - `A2A-Version: 1.0` sent on all requests
 *   - `traceparent` propagated from ExecutionContext for distributed tracing
 *   - Deprecated REST-style method names kept as thin shims
 *
 * In-process bus (`weaveA2ABus`) is unchanged from Phase 1 — it talks directly
 * to `A2AServer.handleMessage()` without HTTP.
 */

import type {
  A2AClient,
  A2AServer,
  A2ATask,
  A2ATaskSendParams,
  A2AStreamEvent,
  A2AListTasksFilter,
  A2ATaskPage,
  A2ATaskResult,
  A2ATaskLegacy,
  A2APushNotificationConfig,
  A2APushNotificationConfigEntry,
  AgentCard,
  InternalA2ABus,
  ExecutionContext,
  Span,
} from '@weaveintel/core';
import { WeaveIntelError, weaveResolveTracer, newUUIDv7 } from '@weaveintel/core';
import { a2aFetch, a2aFetchStream } from './_fetch.js';
import {
  A2A_METHODS,
  A2A_ERROR_CODES,
  A2AJsonRpcError,
  makeRpcRequest,
  parseRpcResponse,
} from './jsonrpc.js';
import { parseSseStream } from './sse-parser.js';

const A2A_VERSION_HEADER = 'A2A-Version';
const A2A_VERSION = '1.0';

// ─── W3C Trace Context ────────────────────────────────────────────────────────

/**
 * Build a W3C `traceparent` header value from the execution context.
 * Format: `00-{traceId32hex}-{spanId16hex}-01`
 */
function buildTraceparent(ctx: ExecutionContext): string | undefined {
  const raw = ctx.executionId;
  if (!raw) return undefined;
  // Pad/trim executionId to 32 hex chars (trace-id)
  const traceId = raw.replace(/-/g, '').padEnd(32, '0').slice(0, 32);
  const spanId = (ctx.parentSpanId ?? raw.replace(/-/g, '')).slice(0, 16).padEnd(16, '0');
  return `00-${traceId}-${spanId}-01`;
}

// ─── Base headers ─────────────────────────────────────────────────────────────

function rpcHeaders(ctx: ExecutionContext, extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    [A2A_VERSION_HEADER]: A2A_VERSION,
    ...extra,
  };
  const traceparent = buildTraceparent(ctx);
  if (traceparent) headers['traceparent'] = traceparent;
  return headers;
}

// ─── Tracing ──────────────────────────────────────────────────────────────────

async function withSpan<T>(
  ctx: ExecutionContext,
  name: string,
  attributes: Record<string, unknown>,
  fn: (span?: Span) => Promise<T>,
): Promise<T> {
  const tracer = weaveResolveTracer(ctx);
  if (!tracer) return fn();
  return tracer.withSpan(ctx, name, (span) => fn(span), attributes);
}

// ─── JSON-RPC POST helper ─────────────────────────────────────────────────────

/**
 * How the client reaches agents. By default the package's hardened fetch (SSRF guard, timeouts, size cap). A host
 * that has its own outbound door (address rules, an outbound log, per-connection credentials) passes `fetch`, and
 * `getHeaders` to add a credential per call: a bearer token from a connection, or a token exchanged for the person
 * the call runs as (on-behalf-of). The hook receives the call's `ExecutionContext`, so it can sign as that person.
 *
 * Secrets stay out of everything the client produces: the values `getHeaders` returns are scrubbed from every error
 * message the client raises, a failing hook is reported without its own message, and URLs in errors and span
 * attributes lose their query string and user info.
 */
export interface A2AClientOptions {
  /** Replaces the hardened fetch for every call (discovery, messages, streams). The caller owns its safety. */
  readonly fetch?: ((input: string, init: RequestInit) => Promise<Response>) | undefined;
  /**
   * Headers added to every call to `url` (for example `authorization`). Called per request, so tokens can rotate.
   * `ctx` is the call's execution context (the person, the tenant); it is absent only on a discovery made without one.
   */
  readonly getHeaders?: ((url: string, ctx?: ExecutionContext) => Promise<Record<string, string>>) | undefined;
}

/** The HTTP client: the core `A2AClient`, with discovery that can run under a caller's context (and credential). */
export interface A2AHttpClient extends A2AClient {
  /** Fetch and validate the agent card. `ctx`, when given, is passed to `getHeaders` (a card behind sign-in). */
  discover(url: string, ctx?: ExecutionContext): Promise<AgentCard>;
}

interface ClientIo {
  readonly fetch: (input: string, init: RequestInit, ctx?: ExecutionContext) => Promise<Response>;
  readonly stream: (input: string, init: RequestInit, ctx?: ExecutionContext) => Promise<Response>;
}

/** A URL safe to show in an error or a span: no user info, no query string, no fragment. */
export function a2aSafeUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return url.split(/[?#]/)[0] ?? '';
  }
}

/** Remove every secret value (header values of 4 characters or more) from a message. */
function scrub(message: string, secrets: readonly string[]): string {
  let out = message;
  for (const s of secrets) {
    if (s.length >= 4) out = out.split(s).join('[redacted]');
    // A bearer value also appears without its scheme.
    const bare = s.replace(/^(bearer|basic|token)\s+/i, '');
    if (bare !== s && bare.length >= 4) out = out.split(bare).join('[redacted]');
  }
  return out;
}

function scrubbedError(err: unknown, secrets: readonly string[]): unknown {
  if (secrets.length === 0) return err;
  if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) return err;
  const message = err instanceof Error ? err.message : String(err);
  const clean = scrub(message, secrets);
  if (err instanceof WeaveIntelError) {
    if (clean === message) return err;
    return new WeaveIntelError({ code: err.code, message: clean, ...(err.retryable !== undefined ? { retryable: err.retryable } : {}) });
  }
  return new WeaveIntelError({ code: 'PROTOCOL_ERROR', message: `A2A request failed: ${clean}` });
}

function clientIo(options: A2AClientOptions): ClientIo {
  const call = async (
    send: (u: string, i: RequestInit) => Promise<Response>,
    url: string,
    init: RequestInit,
    ctx: ExecutionContext | undefined,
  ): Promise<Response> => {
    let extra: Record<string, string> = {};
    if (options.getHeaders !== undefined) {
      try {
        extra = await options.getHeaders(url, ctx);
      } catch (err) {
        // The hook's own message may carry a credential: report the failure, never its text.
        if (err instanceof Error && err.name === 'AbortError') throw err;
        throw new WeaveIntelError({ code: 'AUTH_FAILED', message: `A2A credential hook failed for ${a2aSafeUrl(url)}` });
      }
    }
    const secrets = Object.values(extra).filter((v): v is string => typeof v === 'string' && v.length > 0);
    const merged: RequestInit = secrets.length === 0 && Object.keys(extra).length === 0
      ? init
      : { ...init, headers: { ...(init.headers as Record<string, string> | undefined), ...extra } };
    try {
      return await send(url, merged);
    } catch (err) {
      throw scrubbedError(err, secrets);
    }
  };
  const defaultFetch = (u: string, i: RequestInit): Promise<Response> => a2aFetch(u, i);
  const defaultStream = (u: string, i: RequestInit): Promise<Response> => a2aFetchStream(u, i);
  return {
    fetch: (url, init, ctx) => call(options.fetch ?? defaultFetch, url, init, ctx),
    stream: (url, init, ctx) => call(options.fetch ?? defaultStream, url, init, ctx),
  };
}

async function rpcPost<T>(
  io: ClientIo,
  ctx: ExecutionContext,
  agentUrl: string,
  method: string,
  params: unknown,
  enrichSpan?: (span: Span, result: T) => void,
): Promise<T> {
  const body = JSON.stringify(makeRpcRequest(method, params));

  const execute = async (span?: Span): Promise<T> => {
    const response = await io.fetch(agentUrl, {
      method: 'POST',
      headers: rpcHeaders(ctx),
      body,
      signal: ctx.signal,
    }, ctx);
    if (!response.ok) {
      throw new WeaveIntelError({
        code: 'PROTOCOL_ERROR',
        message: `A2A ${method} failed: HTTP ${response.status} ${response.statusText}`,
      });
    }
    const json = await response.json();
    try {
      const result = parseRpcResponse<T>(json);
      if (span && enrichSpan) enrichSpan(span, result);
      return result;
    } catch (err) {
      if (err instanceof A2AJsonRpcError) {
        throw new WeaveIntelError({
          code: err.code === A2A_ERROR_CODES.TASK_NOT_FOUND ? 'NOT_FOUND' : 'PROTOCOL_ERROR',
          message: `A2A ${method} error ${err.code}: ${err.message}`,
        });
      }
      throw err;
    }
  };

  return withSpan(ctx, `a2a.client.${method}`, { 'a2a.method': method, 'a2a.agentUrl': a2aSafeUrl(agentUrl) }, execute);
}

// ─── HTTP-based A2A client (JSON-RPC 2.0) ────────────────────────────────────

export function weaveA2AClient(options: A2AClientOptions = {}): A2AHttpClient {
  const io = clientIo(options);
  return {
    // ── Discovery ───────────────────────────────────────────────────────────────

    async discover(url: string, ctx?: ExecutionContext): Promise<AgentCard> {
      const base = url.replace(/\/$/, '');
      const v1Path = `${base}/.well-known/agent-card.json`;
      const legacyPath = `${base}/.well-known/agent.json`;

      let response = await io.fetch(v1Path, { headers: { [A2A_VERSION_HEADER]: A2A_VERSION }, ...(ctx?.signal ? { signal: ctx.signal } : {}) }, ctx);
      if (!response.ok && response.status === 404) {
        response = await io.fetch(legacyPath, { headers: { [A2A_VERSION_HEADER]: A2A_VERSION }, ...(ctx?.signal ? { signal: ctx.signal } : {}) }, ctx);
      }
      if (!response.ok) {
        throw new WeaveIntelError({
          code: 'PROTOCOL_ERROR',
          message: `A2A discovery failed at ${a2aSafeUrl(v1Path)}: HTTP ${response.status}`,
        });
      }
      const card = await response.json() as AgentCard;

      if (!card || typeof card.name !== 'string' || !card.name) {
        throw new WeaveIntelError({
          code: 'PROTOCOL_ERROR',
          message: `A2A agent card from ${a2aSafeUrl(v1Path)} is missing a valid "name" field`,
        });
      }

      // H-14 origin check: card endpoint must share origin with discovery URL
      const cardEndpointUrl = card.supportedInterfaces?.[0]?.url ?? card.url;
      if (!cardEndpointUrl) {
        throw new WeaveIntelError({
          code: 'PROTOCOL_ERROR',
          message: `A2A agent card from ${a2aSafeUrl(v1Path)} has no "supportedInterfaces[0].url" or "url" field`,
        });
      }

      try {
        const requestedOrigin = new URL(v1Path).origin;
        const cardOrigin = new URL(cardEndpointUrl).origin;
        if (cardOrigin !== requestedOrigin) {
          throw new WeaveIntelError({
            code: 'PROTOCOL_ERROR',
            message: `A2A card URL origin mismatch: card claims "${cardOrigin}" but fetched from "${requestedOrigin}"`,
          });
        }
      } catch (err) {
        if (err instanceof WeaveIntelError) throw err;
        if (!cardEndpointUrl.startsWith('http')) return card; // non-http scheme (tests)
        throw new WeaveIntelError({
          code: 'PROTOCOL_ERROR',
          message: `A2A agent card endpoint is not a valid URL: ${a2aSafeUrl(cardEndpointUrl)}`,
        });
      }

      return card;
    },

    // ── v1.0 methods (JSON-RPC 2.0) ─────────────────────────────────────────────

    async sendMessage(ctx: ExecutionContext, agentUrl: string, params: A2ATaskSendParams): Promise<A2ATask> {
      return rpcPost<A2ATask>(io, ctx, agentUrl, A2A_METHODS.SEND_MESSAGE, params, (span, task) => {
        span.setAttribute('a2a.taskId', task.id);
        span.setAttribute('a2a.contextId', task.contextId);
        span.setAttribute('a2a.taskState', task.status.state);
      });
    },

    async *streamMessage(ctx: ExecutionContext, agentUrl: string, params: A2ATaskSendParams): AsyncIterable<A2AStreamEvent> {
      const rpcReq = makeRpcRequest(A2A_METHODS.SEND_STREAMING_MESSAGE, params);
      const body = JSON.stringify(rpcReq);

      const response = await withSpan(ctx, 'a2a.client.SendStreamingMessage', { 'a2a.method': 'SendStreamingMessage', 'a2a.agentUrl': a2aSafeUrl(agentUrl) }, () =>
        io.stream(agentUrl, {
          method: 'POST',
          headers: rpcHeaders(ctx, { Accept: 'text/event-stream' }),
          body,
          signal: ctx.signal,
        }, ctx),
      );

      if (!response.ok || !response.body) {
        throw new WeaveIntelError({
          code: 'PROTOCOL_ERROR',
          message: `A2A SendStreamingMessage failed: HTTP ${response.status}`,
        });
      }

      yield* parseSseStream<A2AStreamEvent>(response.body);
    },

    async getTask(ctx: ExecutionContext, agentUrl: string, taskId: string, historyLength?: number): Promise<A2ATask> {
      const params: Record<string, unknown> = { id: taskId };
      if (historyLength !== undefined) params['historyLength'] = historyLength;
      return rpcPost<A2ATask>(io, ctx, agentUrl, A2A_METHODS.GET_TASK, params, (span, task) => {
        span.setAttribute('a2a.taskId', task.id);
        span.setAttribute('a2a.contextId', task.contextId);
        span.setAttribute('a2a.taskState', task.status.state);
      });
    },

    async listTasks(ctx: ExecutionContext, agentUrl: string, filter?: A2AListTasksFilter): Promise<A2ATaskPage> {
      const params: Record<string, unknown> = {};
      if (filter?.contextId) params['contextId'] = filter.contextId;
      if (filter?.state) params['status'] = filter.state; // spec uses "status" in ListTasks params
      if (filter?.pageSize) params['pageSize'] = filter.pageSize;
      if (filter?.pageToken) params['pageToken'] = filter.pageToken;
      if (filter?.statusTimestampAfter) params['statusTimestampAfter'] = filter.statusTimestampAfter;
      return rpcPost<A2ATaskPage>(io, ctx, agentUrl, A2A_METHODS.LIST_TASKS, params);
    },

    async cancelTask(ctx: ExecutionContext, agentUrl: string, taskId: string): Promise<void> {
      await rpcPost<unknown>(io, ctx, agentUrl, A2A_METHODS.CANCEL_TASK, { id: taskId });
    },

    async *subscribeToTask(ctx: ExecutionContext, agentUrl: string, taskId: string): AsyncIterable<A2AStreamEvent> {
      const rpcReq = makeRpcRequest(A2A_METHODS.SUBSCRIBE_TO_TASK, { id: taskId });
      const response = await withSpan(ctx, 'a2a.client.SubscribeToTask', { 'a2a.method': 'SubscribeToTask', 'a2a.agentUrl': a2aSafeUrl(agentUrl), 'a2a.taskId': taskId }, () =>
        io.stream(agentUrl, {
          method: 'POST',
          headers: rpcHeaders(ctx, { Accept: 'text/event-stream' }),
          body: JSON.stringify(rpcReq),
          signal: ctx.signal,
        }, ctx),
      );

      if (!response.ok || !response.body) {
        throw new WeaveIntelError({
          code: 'PROTOCOL_ERROR',
          message: `A2A SubscribeToTask failed: HTTP ${response.status}`,
        });
      }

      yield* parseSseStream<A2AStreamEvent>(response.body);
    },

    // ── Push Notifications (A2A v1.0) ─────────────────────────────────────────

    async createPushConfig(
      ctx: ExecutionContext,
      agentUrl: string,
      taskId: string,
      config: A2APushNotificationConfig,
    ): Promise<A2APushNotificationConfigEntry> {
      return rpcPost<A2APushNotificationConfigEntry>(
        io,
        ctx, agentUrl, A2A_METHODS.CREATE_PUSH_CONFIG, { taskId, config },
      );
    },

    async getPushConfig(
      ctx: ExecutionContext,
      agentUrl: string,
      taskId: string,
      configId: string,
    ): Promise<A2APushNotificationConfigEntry> {
      return rpcPost<A2APushNotificationConfigEntry>(
        io,
        ctx, agentUrl, A2A_METHODS.GET_PUSH_CONFIG, { taskId, pushConfigId: configId },
      );
    },

    async listPushConfigs(
      ctx: ExecutionContext,
      agentUrl: string,
      taskId: string,
    ): Promise<readonly A2APushNotificationConfigEntry[]> {
      const res = await rpcPost<{ configs: A2APushNotificationConfigEntry[] }>(
        io,
        ctx, agentUrl, A2A_METHODS.LIST_PUSH_CONFIGS, { taskId },
      );
      return res.configs ?? [];
    },

    async deletePushConfig(
      ctx: ExecutionContext,
      agentUrl: string,
      taskId: string,
      configId: string,
    ): Promise<boolean> {
      await rpcPost<unknown>(
        io,
        ctx, agentUrl, A2A_METHODS.DELETE_PUSH_CONFIG, { taskId, pushConfigId: configId },
      );
      return true;
    },

    // ── Deprecated v0.3 compat ────────────────────────────────────────────────

    /** @deprecated Use sendMessage(). */
    async sendTask(ctx: ExecutionContext, agentUrl: string, task: A2ATaskLegacy): Promise<A2ATaskResult> {
      const params: A2ATaskSendParams = { message: task.input, metadata: task.metadata };
      const result = await this.sendMessage(ctx, agentUrl, params);
      const outputText = result.artifacts[0]?.parts[0]?.text;
      return {
        id: task.id,
        status: result.status.state === 'TASK_STATE_COMPLETED' ? 'completed' : 'failed',
        output: outputText ? { role: 'agent', parts: [{ text: outputText }] } : undefined,
        error: result.status.state !== 'TASK_STATE_COMPLETED'
          ? result.status.message?.parts[0]?.text
          : undefined,
      };
    },

    /** @deprecated Use streamMessage(). */
    async *streamTask(ctx: ExecutionContext, agentUrl: string, task: A2ATaskLegacy): AsyncIterable<A2ATaskResult> {
      const params: A2ATaskSendParams = { message: task.input, metadata: task.metadata };
      for await (const event of this.streamMessage(ctx, agentUrl, params)) {
        if ('task' in event) {
          const t = event.task;
          const outputText = t.artifacts[0]?.parts[0]?.text;
          yield {
            id: task.id,
            status: t.status.state === 'TASK_STATE_COMPLETED' ? 'completed' : 'failed',
            output: outputText ? { role: 'agent', parts: [{ text: outputText }] } : undefined,
          };
        } else if ('statusUpdate' in event) {
          yield { id: task.id, status: 'working' };
        } else if ('artifactUpdate' in event) {
          const text = event.artifactUpdate.artifact.parts[0]?.text;
          if (text) {
            yield { id: task.id, status: 'working', output: { role: 'agent', parts: [{ text }] }, metadata: { partial: true } };
          }
        }
      }
    },

    /** @deprecated Use getTask(). */
    async getTaskStatus(ctx: ExecutionContext, agentUrl: string, taskId: string): Promise<A2ATaskResult> {
      const task = await this.getTask(ctx, agentUrl, taskId);
      const outputText = task.artifacts[0]?.parts[0]?.text;
      return {
        id: taskId,
        status: task.status.state === 'TASK_STATE_COMPLETED' ? 'completed'
          : task.status.state === 'TASK_STATE_FAILED' ? 'failed'
          : task.status.state === 'TASK_STATE_WORKING' ? 'working'
          : 'submitted',
        output: outputText ? { role: 'agent', parts: [{ text: outputText }] } : undefined,
      };
    },
  };
}

// ─── Internal A2A bus (in-process delegation — unchanged from Phase 1) ────────

export function weaveA2ABus(): InternalA2ABus {
  const agents = new Map<string, A2AServer>();

  return {
    register(name: string, handler: A2AServer): void {
      agents.set(name, handler);
    },

    unregister(name: string): void {
      agents.delete(name);
    },

    async send(ctx: ExecutionContext, target: string, params: A2ATaskSendParams): Promise<A2ATask> {
      const agent = agents.get(target);
      if (!agent) {
        throw new WeaveIntelError({
          code: 'NOT_FOUND',
          message: `A2A agent not found: "${target}". Available: ${[...agents.keys()].join(', ')}`,
        });
      }
      if (agent.handleMessage) {
        return agent.handleMessage(ctx, params);
      }
      // Deprecated fallback for handleTask implementations
      if (agent.handleTask) {
        const taskId = newUUIDv7();
        const legacyResult = await agent.handleTask(ctx, {
          id: taskId,
          input: params.message,
          metadata: params.metadata,
        });
        return {
          id: legacyResult.id,
          contextId: params.message.contextId ?? legacyResult.id,
          status: {
            state: legacyResult.status === 'completed' ? 'TASK_STATE_COMPLETED' : 'TASK_STATE_FAILED',
            timestamp: new Date().toISOString(),
          },
          artifacts: legacyResult.output
            ? [{ artifactId: `${legacyResult.id}-output`, name: 'output', parts: legacyResult.output.parts }]
            : [],
          history: [params.message],
        };
      }
      throw new WeaveIntelError({
        code: 'PROTOCOL_ERROR',
        message: `A2A agent "${target}" implements neither handleMessage nor handleTask`,
      });
    },

    discover(name: string): AgentCard | undefined {
      return agents.get(name)?.card;
    },

    listAgents(): AgentCard[] {
      return [...agents.values()].map((a) => a.card);
    },
  };
}
