/**
 * MCP browser auth & handoff tools — credential-based login, cookie management,
 * auth detection, and human-in-the-loop browser handoff.
 *
 * These tools extend the core browser automation with authentication awareness:
 *   • browser_detect_auth  — analyze page for login forms, CAPTCHA, 2FA
 *   • browser_login        — auto-login using stored credentials (form-fill, cookie, header)
 *   • browser_save_cookies — save the person's sign-in state, sealed (cookie values never reach the model)
 *   • browser_handoff_request — the person takes over: signs in / does MFA themselves in a live view, or helps
 *   • browser_handoff_resume  — resume once the person is done (and save their sign-in)
 *
 * Every session belongs to {tenant, person}: a session id from another owner is refused. Steps that submit
 * (login, SSO) go through `confirmStep`; the allowed hosts are checked after them; pages come back untrusted.
 */
import type { ToolInput, ToolOutput, ExecutionContext } from '@weaveintel/core';
import { newUUIDv7 } from '@weaveintel/core';
import {
  defineUiTool,
  isHostAllowed,
  untrustedOutput,
  type UiEffect,
  type UiSafetyOptions,
  type UiTool,
} from '@weaveintel/tools/ui-safety';
import { BrowserPool, type BrowserSession } from './automation.js';
import { detectLoginForm } from './snapshot.js';
import type { BrowserAuthConfig, FormFillAuth, HandoffRequest, SSOPassThroughAuth } from './auth-types.js';
import type { DurableBrowserHandoffStore } from './durable-handoff.js';
import type { AutomationSessionPool } from './mcp-automation.js';
import { ownerRefusal } from './mcp-automation.js';
import {
  assertSessionOwner,
  BrowserSessionOwnerError,
  ownerFromContext,
  saveBrowserState,
  type PersonBrowsingOptions,
} from './person.js';

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

function ok(data: unknown): ToolOutput { return { content: JSON.stringify(data) }; }
function err(msg: string): ToolOutput  { return { content: JSON.stringify({ error: msg }), isError: true }; }

function str(inp: ToolInput, key: string): string   { return String(inp.arguments[key] ?? ''); }

const SESSION_PARAM = { sessionId: { type: 'string' as const, description: 'Session ID returned by browser_open' } };

/* ------------------------------------------------------------------ */
/*  Pending handoff requests (in-memory, keyed by taskId)              */
/* ------------------------------------------------------------------ */

const pendingHandoffs = new Map<string, HandoffRequest>();

export function getPendingHandoff(taskId: string): HandoffRequest | undefined {
  return pendingHandoffs.get(taskId);
}

export function resolvePendingHandoff(taskId: string): boolean {
  return pendingHandoffs.delete(taskId);
}

/** Mark an in-memory handoff done (the person finished); `browser_handoff_resume` then proceeds. */
export function completePendingHandoff(taskId: string): boolean {
  const request = pendingHandoffs.get(taskId);
  if (!request) return false;
  pendingHandoffs.set(taskId, { ...request, status: 'completed' });
  return true;
}

/** The module map as a handoff store: the default when no durable store is given. */
const inMemoryHandoffStore: DurableBrowserHandoffStore = {
  async set(taskId, request) { pendingHandoffs.set(taskId, request); },
  async get(taskId) { return pendingHandoffs.get(taskId); },
  async resolve(taskId) { return pendingHandoffs.delete(taskId); },
  async list() { return [...pendingHandoffs.values()]; },
};

/** The handoff a session is waiting on, so a resume after `resolvePendingHandoff` still matches it. */
const sessionHandoff = new WeakMap<object, string>();

export function listPendingHandoffs(): HandoffRequest[] {
  return [...pendingHandoffs.values()];
}

/* ------------------------------------------------------------------ */
/*  Auth context — set by the app layer per-request                    */
/* ------------------------------------------------------------------ */

export interface BrowserAuthProvider {
  /** Look up stored credentials for a URL and return decrypted config */
  getCredential(url: string, userId?: string): Promise<BrowserAuthConfig | null>;
  /** Called when a handoff is requested — the app layer emits SSE events etc. */
  onHandoffRequest?(request: HandoffRequest): void;
  /** Look up a linked SSO identity provider session (cookies from IdP domain) */
  getSSOSession?(identityProvider: string, userId?: string): Promise<SSOPassThroughAuth | null>;
  /** Save a captured SSO session for reuse across sites */
  saveSSOSession?(session: SSOPassThroughAuth, userId?: string): Promise<void>;
  /** List all linked SSO identity providers */
  listSSOProviders?(userId?: string): Promise<Array<{ provider: string; email?: string; linkedAt: string }>>;
}

function inferProviderFromUrl(url: string): string | null {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host === 'github.com' || host.endsWith('.github.com')) return 'github';
    if (host === 'google.com' || host.endsWith('.google.com')) return 'google';
    if (host.endsWith('.microsoft.com') || host.endsWith('.live.com') || host === 'login.microsoftonline.com') return 'microsoft';
    if (host.endsWith('.apple.com') || host.endsWith('.icloud.com')) return 'apple';
    if (host === 'facebook.com' || host.endsWith('.facebook.com')) return 'facebook';
  } catch {
    // Ignore malformed URLs.
  }
  return null;
}

let _authProvider: BrowserAuthProvider | null = null;

export function setBrowserAuthProvider(provider: BrowserAuthProvider): void {
  _authProvider = provider;
}

/* ------------------------------------------------------------------ */
/*  Tool definitions                                                   */
/* ------------------------------------------------------------------ */

export interface BrowserAuthToolOptions extends UiSafetyOptions, PersonBrowsingOptions {
  /** The session pool; use the same one as `createAutomationTools`. Default: `BrowserPool.instance()`. */
  readonly pool?: AutomationSessionPool;
  /** Where handoffs are kept. Default: in memory (`getPendingHandoff` and friends). */
  readonly handoffStore?: DurableBrowserHandoffStore;
  /** A live view of the session for the person to sign in or help in (a screencast URL, say). */
  readonly liveView?: (session: BrowserSession, request: HandoffRequest) => Promise<string | undefined>;
  /** The credential provider. Default: the one given to `setBrowserAuthProvider`. */
  readonly authProvider?: BrowserAuthProvider;
}

type AuthSpec = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  effect: UiEffect;
  summary: (inp: ToolInput) => string;
  run: (ctx: ExecutionContext, inp: ToolInput) => Promise<ToolOutput>;
};

export function createBrowserAuthTools(options: BrowserAuthToolOptions = {}): UiTool[] {
  const pool = () => options.pool ?? BrowserPool.instance();
  const handoffs = options.handoffStore ?? inMemoryHandoffStore;
  const authProvider = () => options.authProvider ?? _authProvider;
  const ownerOf = (ctx: ExecutionContext) => (options.sessionOwner ?? ownerFromContext)(ctx);
  const sessionFor = (ctx: ExecutionContext, inp: ToolInput): BrowserSession => {
    const owner = ownerOf(ctx);
    const s = pool().require(str(inp, 'sessionId'), owner);
    assertSessionOwner(s, owner);
    return s;
  };
  /** Page content back to the model, marked untrusted; refused if a login or SSO step left the allowed hosts. */
  const pageOk = async (s: BrowserSession, data: Record<string, unknown>): Promise<ToolOutput> => {
    const url = s.page.url();
    if (options.allowedHosts !== undefined && !isHostAllowed(url, options.allowedHosts)) {
      await s.page.goto('about:blank').catch(() => {});
      return { content: JSON.stringify({ refused: 'host_not_allowed', error: `refused: the page moved to ${url}, outside the allowed hosts` }), isError: true, metadata: { refused: 'host_not_allowed' } };
    }
    return untrustedOutput(data, { source: 'page', url });
  };
  const tool = (spec: AuthSpec): UiTool =>
    defineUiTool(
      {
        schema: { name: spec.name, description: spec.description, parameters: spec.parameters, riskLevel: spec.effect, tags: ['browser', 'browser-auth'] },
        describe: (ctx, inp) => {
          let url: string | undefined;
          try { url = sessionFor(ctx, inp).page.url(); } catch { url = undefined; }
          return { action: spec.name.replace(/^browser_/, ''), ...(url ? { url } : {}), summary: `${spec.summary(inp)}${url ? ` on ${url}` : ''}` };
        },
        async execute(ctx, inp) {
          try {
            return await spec.run(ctx, inp);
          } catch (e) {
            if (e instanceof BrowserSessionOwnerError) return ownerRefusal(e);
            return err((e as Error).message);
          }
        },
      },
      options,
    );

  /** An owner refusal comes back as such; any other error as a plain tool error. */
  const fail = (e: unknown): ToolOutput => (e instanceof BrowserSessionOwnerError ? ownerRefusal(e) : err((e as Error).message));
  /** These tools keep their own bodies; they take the effect, the confirmation and the description from here. */
  const legacy = (effect: UiEffect, summary: string, t: { schema: { name: string; description: string; parameters: Record<string, unknown> }; invoke: (ctx: ExecutionContext, inp: ToolInput) => Promise<ToolOutput> }): UiTool =>
    tool({ ...t.schema, effect, summary: () => summary, run: (ctx, inp) => t.invoke(ctx, inp) });

  return [

    /* ==================== Detect Auth ==================== */

    legacy('read-only', 'Check the page for a sign-in form', {
      schema: {
        name: 'browser_detect_auth',
        description: 'Analyze the current page to detect if it contains a login form, CAPTCHA, 2FA prompt, or OAuth buttons. Returns detection details including element refs for username/password fields. Use this before attempting to log in.',
        parameters: {
          type: 'object',
          properties: { ...SESSION_PARAM },
          required: ['sessionId'],
        },
      },
      async invoke(ctx: ExecutionContext, inp: ToolInput): Promise<ToolOutput> {
        try {
          const session = sessionFor(ctx, inp);
          const snapshot = await session.snapshot();
          const detection = detectLoginForm(snapshot);
          return pageOk(session, { ...detection });
        } catch (e) { return fail(e); }
      },
    }),

    /* ==================== Login ==================== */

    legacy('external-side-effect', 'Sign in with the stored credential', {
      schema: {
        name: 'browser_login',
        description: 'Attempt to log into the current page using stored credentials. For form_fill auth: auto-detects or uses provided username/password field refs and submits. For cookie/header auth: credentials are injected at the browser context level. Requires credentials to be stored first via the credential vault. Passwords are never returned in the output.',
        parameters: {
          type: 'object',
          properties: {
            ...SESSION_PARAM,
            credentialId: { type: 'string', description: 'Optional: specific credential ID to use. If omitted, auto-matches by current page URL.' },
            usernameRef: { type: 'number', description: 'Optional: ref of username field (from browser_detect_auth). Auto-detected if omitted.' },
            passwordRef: { type: 'number', description: 'Optional: ref of password field (from browser_detect_auth). Auto-detected if omitted.' },
            submitRef: { type: 'number', description: 'Optional: ref of submit button. Auto-detected if omitted.' },
          },
          required: ['sessionId'],
        },
      },
      async invoke(ctx: ExecutionContext, inp: ToolInput): Promise<ToolOutput> {
        const authP = authProvider();
        try {
          if (!authP) return err('No credential provider configured. Store credentials first via the admin UI.');
          const session = sessionFor(ctx, inp);
          const pageUrl = session.page.url();

          const authConfig = await authP.getCredential(pageUrl, ctx.userId);
          if (!authConfig) {
            // If no website credential exists, try SSO pass-through by URL provider.
            const inferredProvider = inferProviderFromUrl(pageUrl);
            if (inferredProvider && authP.getSSOSession) {
              const ssoSession = await authP.getSSOSession(inferredProvider, ctx.userId);
              if (ssoSession && ssoSession.cookies.length > 0) {
                await session.context.addCookies(ssoSession.cookies.map(c => ({
                  name: c.name,
                  value: c.value,
                  domain: c.domain,
                  path: c.path ?? '/',
                  secure: c.secure ?? false,
                  httpOnly: c.httpOnly ?? false,
                  sameSite: (c.sameSite ?? 'Lax') as 'Strict' | 'Lax' | 'None',
                  expires: c.expires ?? -1,
                })));
                await session.page.reload({ waitUntil: 'domcontentloaded' });
                await session.settle();
                const newSnapshot = await session.snapshot();
                return pageOk(session, {
                  success: true,
                  postLoginUrl: session.page.url(),
                  authMethod: 'sso_passthrough',
                  provider: inferredProvider,
                  snapshot: newSnapshot.text,
                });
              }
            }
            return err(`No stored credentials found for ${pageUrl}. Add credentials in Settings → Website Credentials, or capture an SSO session for pass-through.`);
          }

          if (authConfig.method === 'form_fill') {
            const formAuth = authConfig as FormFillAuth;
            const snapshot = await session.snapshot();
            const detection = detectLoginForm(snapshot);

            // Resolve field refs
            const usernameRef = inp.arguments['usernameRef'] as number | undefined
              ?? detection.usernameRef
              ?? (formAuth.selectors?.username ? undefined : undefined);
            const passwordRef = inp.arguments['passwordRef'] as number | undefined
              ?? detection.passwordRef;
            const submitRef = inp.arguments['submitRef'] as number | undefined
              ?? detection.submitRef;

            if (passwordRef == null) return err('Could not find password field. Use browser_detect_auth and provide passwordRef manually.');

            // Fill username
            if (usernameRef != null) {
              const usernameLocator = session.locator({ ref: usernameRef });
              await usernameLocator.fill(formAuth.username);
            } else if (formAuth.selectors?.username) {
              await session.page.locator(formAuth.selectors.username).fill(formAuth.username);
            }

            // Fill password
            const passwordLocator = session.locator({ ref: passwordRef });
            await passwordLocator.fill(formAuth.password);

            // Submit
            if (submitRef != null) {
              const submitLocator = session.locator({ ref: submitRef });
              await submitLocator.click();
            } else if (formAuth.selectors?.submit) {
              await session.page.locator(formAuth.selectors.submit).click();
            } else {
              // Try pressing Enter on the password field
              await passwordLocator.press('Enter');
            }

            // Wait for navigation
            await session.settle();
            const newSnapshot = await session.snapshot();

            // Check if still on login page
            const postDetection = detectLoginForm(newSnapshot);

            return pageOk(session, {
              success: !postDetection.detected || postDetection.type !== 'login',
              postLoginUrl: session.page.url(),
              authMethod: 'form_fill',
              snapshot: newSnapshot.text,
              // Never expose credentials in output
            });
          }

          if (authConfig.method === 'cookie' || authConfig.method === 'header') {
            // These are already injected at BrowserContext level via openWithAuth.
            // If the user opened without auth, we can reload with cookie injection.
            if (authConfig.method === 'cookie') {
              const cookieAuth = authConfig as import('./auth-types.js').CookieAuth;
              await session.context.addCookies(cookieAuth.cookies.map(c => ({
                name: c.name,
                value: c.value,
                domain: c.domain,
                path: c.path ?? '/',
                secure: c.secure ?? false,
                httpOnly: c.httpOnly ?? false,
                sameSite: (c.sameSite ?? 'Lax') as 'Strict' | 'Lax' | 'None',
                expires: c.expires ?? -1,
              })));
              await session.page.reload({ waitUntil: 'domcontentloaded' });
              await session.settle();
            }
            const newSnapshot = await session.snapshot();
            return pageOk(session, {
              success: true,
              postLoginUrl: session.page.url(),
              authMethod: authConfig.method,
              snapshot: newSnapshot.text,
            });
          }

          return err(`Auth method '${authConfig.method}' is not yet supported for browser_login. For SSO/OAuth, use browser_sso_login instead.`);
        } catch (e) { return fail(e); }
      },
    }),

    /* ==================== Save Cookies ==================== */

    tool({
      name: 'browser_save_cookies',
      description: "Save this browser session's sign-in state (cookies and local storage) for the person, sealed, so the next session on this site starts signed in. Returns only that it was saved, for which host and until when; cookie values are never returned.",
      parameters: {
        type: 'object',
        properties: { ...SESSION_PARAM },
        required: ['sessionId'],
      },
      effect: 'write',
      summary: () => 'Save the sign-in state, sealed',
      async run(ctx, inp) {
        const session = sessionFor(ctx, inp);
        return ok(await saveBrowserState(options, ownerOf(ctx), session));
      },
    }),

    /* ==================== Handoff Request ==================== */

    tool({
      name: 'browser_handoff_request',
      description: 'Hand the browser to the person. Use kind="sign_in" when the page needs a sign-in, MFA or a one-time code: the person signs in themselves in a live view (never ask for or type a password). Use kind="assist" for anything else a person must do (CAPTCHA, a judgment call). The session pauses; call browser_handoff_resume with the taskId, which answers "waiting" until the person is done.',
      parameters: {
        type: 'object',
        properties: {
          ...SESSION_PARAM,
          reason: { type: 'string', description: 'Why the person is needed (e.g. "Sign-in with MFA", "CAPTCHA detected")' },
          kind: { type: 'string', enum: ['sign_in', 'assist'], description: 'sign_in: the person signs in; assist: anything else (default)' },
        },
        required: ['sessionId', 'reason'],
      },
      effect: 'read-only',
      summary: () => 'Hand the browser to the person',
      async run(ctx, inp) {
        const session = sessionFor(ctx, inp);
        const reason = str(inp, 'reason');
        if (session.handoffState !== 'none') {
          return err(`Session already has a pending handoff (state: ${session.handoffState}).`);
        }
        const owner = ownerOf(ctx);
        const taskId = newUUIDv7();
        const request: HandoffRequest = {
          taskId,
          sessionId: session.id,
          reason,
          kind: str(inp, 'kind') === 'sign_in' ? 'sign_in' : 'assist',
          status: 'pending',
          // For the person's view of the handoff only; never returned to the model.
          screenshot: await session.screenshot(),
          pageUrl: session.page.url(),
          createdAt: new Date().toISOString(),
          ...(owner ? { tenantId: owner.tenantId, personId: owner.personId } : {}),
        };
        const live = await options.liveView?.(session, request);
        if (live) request.liveViewUrl = live;
        session.handoffState = 'pending';
        sessionHandoff.set(session, taskId);
        await handoffs.set(taskId, request);
        authProvider()?.onHandoffRequest?.(request);
        return ok({
          taskId,
          status: 'pending',
          kind: request.kind,
          message: `The person has been asked to ${request.kind === 'sign_in' ? 'sign in' : 'help'}${live ? ' in a live view' : ''}. Reason: ${reason}. Call browser_handoff_resume with this taskId; it answers "waiting" until they are done.`,
        });
      },
    }),

    /* ==================== Handoff Resume ==================== */

    tool({
      name: 'browser_handoff_resume',
      description: 'Take the browser back after the person is done (signed in, passed MFA, solved a CAPTCHA). Answers "waiting" while they are not done yet. After a sign-in the sign-in state is saved for next time. Returns a fresh page snapshot (untrusted page content).',
      parameters: {
        type: 'object',
        properties: {
          ...SESSION_PARAM,
          taskId: { type: 'string', description: 'The taskId returned by browser_handoff_request' },
        },
        required: ['sessionId', 'taskId'],
      },
      effect: 'read-only',
      summary: () => 'Take the browser back from the person',
      async run(ctx, inp) {
        const session = sessionFor(ctx, inp);
        const taskId = str(inp, 'taskId');
        const owner = ownerOf(ctx);
        const request = await handoffs.get(taskId);
        if (request) {
          if (request.sessionId !== session.id) return err(`Handoff ${taskId} is for another browser session.`);
          const requestOwner = request.tenantId && request.personId ? { tenantId: request.tenantId, personId: request.personId } : undefined;
          assertSessionOwner({ id: session.id, ...(requestOwner ? { owner: requestOwner } : {}) }, owner);
          if (request.status === 'pending') return ok({ status: 'waiting', taskId, message: 'The person is not done yet. Wait, then call browser_handoff_resume again.' });
        } else if (sessionHandoff.get(session) !== taskId) {
          // Not in the store and not this session's handoff: a taskId that was never issued here.
          return err(`No handoff ${taskId} for this browser session.`);
        }

        await handoffs.resolve(taskId);
        sessionHandoff.delete(session);
        session.handoffState = 'none';
        session.touch();
        await session.settle();

        // After a sign-in, keep the person's sign-in state for next time (sealed; nothing returned).
        let signInSaved = false;
        if (request?.kind === 'sign_in' && options.stateStore && owner) {
          await saveBrowserState(options, owner, session);
          signInSaved = true;
        }
        const snapshot = await session.snapshot();
        return pageOk(session, { status: 'resumed', signInSaved, pageUrl: session.page.url(), snapshot: snapshot.text });
      },
    }),

    /* ==================== SSO Login ==================== */

    legacy('external-side-effect', 'Sign in through the identity provider', {
      schema: {
        name: 'browser_sso_login',
        description: 'Attempt SSO/OAuth login on the current page using a linked identity provider session (Google, GitHub, Microsoft, etc.). Injects the IdP session cookies, then clicks the matching SSO button. The OAuth redirect should complete automatically since the user is already "signed in" to the IdP. If no linked session exists for the detected IdP, returns an error suggesting browser_capture_sso.',
        parameters: {
          type: 'object',
          properties: {
            ...SESSION_PARAM,
            provider: { type: 'string', description: 'Identity provider to use: google, github, microsoft, apple, facebook. If omitted, auto-detects from OAuth buttons on the page.' },
            buttonRef: { type: 'number', description: 'Optional: ref of the SSO button to click (from browser_detect_auth). Auto-detected if omitted.' },
          },
          required: ['sessionId'],
        },
      },
      async invoke(ctx: ExecutionContext, inp: ToolInput): Promise<ToolOutput> {
        const authP = authProvider();
        try {
          if (!authP?.getSSOSession) return err('SSO pass-through not configured. Link an identity provider session first via the admin UI or browser_capture_sso.');
          const session = sessionFor(ctx, inp);
          let provider = str(inp, 'provider').toLowerCase();

          // Auto-detect OAuth provider from page if not specified
          if (!provider) {
            const snapshot = await session.snapshot();
            const detection = detectLoginForm(snapshot);
            if (detection.oauthButtons.length === 0) return err('No SSO/OAuth buttons detected on this page. Use browser_login for form-based login instead.');
            // Pick the first recognized provider
            const providerKeywords = ['google', 'github', 'microsoft', 'apple', 'facebook'];
            for (const btn of detection.oauthButtons) {
              const found = providerKeywords.find(k => btn.toLowerCase().includes(k));
              if (found) { provider = found; break; }
            }
            if (!provider) return err(`Found OAuth buttons (${detection.oauthButtons.join(', ')}) but could not identify a supported identity provider.`);
          }

          // Look up the linked SSO session
          const ssoSession = await authP.getSSOSession(provider, ctx.userId);
          if (!ssoSession) {
            return err(`No linked ${provider} session found. Use browser_capture_sso after completing a manual ${provider} login to capture the session for future SSO pass-through.`);
          }

          // Inject IdP cookies into the browser context
          if (ssoSession.cookies.length > 0) {
            await session.context.addCookies(ssoSession.cookies.map(c => ({
              name: c.name,
              value: c.value,
              domain: c.domain,
              path: c.path ?? '/',
              secure: c.secure ?? false,
              httpOnly: c.httpOnly ?? false,
              sameSite: (c.sameSite ?? 'Lax') as 'Strict' | 'Lax' | 'None',
              expires: c.expires ?? -1,
            })));
          }

          // Find and click the SSO button
          const snapshot = await session.snapshot();
          const detection = detectLoginForm(snapshot);
          let targetRef = inp.arguments['buttonRef'] as number | undefined;

          if (targetRef == null) {
            // Find the button matching this provider
            const allEls = snapshot.elements ?? [];
            const target = allEls.find((e: { role?: string; name?: string; ref?: number }) =>
              (e.role === 'button' || e.role === 'link') &&
              e.name?.toLowerCase().includes(provider) &&
              (e.name?.toLowerCase().includes('sign') || e.name?.toLowerCase().includes('log') || e.name?.toLowerCase().includes('continue')),
            );
            if (target) targetRef = target.ref;
          }

          if (targetRef == null) return err(`Could not find a "${provider}" SSO button on the page. Available buttons: ${detection.oauthButtons.join(', ')}`);

          // Click the SSO button
          const btnLocator = session.locator({ ref: targetRef });
          await btnLocator.click();

          // Wait for OAuth redirect chain to complete
          await session.page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
          await session.settle();

          const newSnapshot = await session.snapshot();
          const postDetection = detectLoginForm(newSnapshot);
          const success = !postDetection.detected || postDetection.type !== 'login';

          return pageOk(session, {
            success,
            provider,
            postLoginUrl: session.page.url(),
            authMethod: 'sso_passthrough',
            email: ssoSession.email,
            snapshot: newSnapshot.text,
            ...(success ? {} : { hint: 'SSO redirect may have required re-authentication. Try browser_capture_sso to refresh the IdP session, or use browser_handoff_request for human assistance.' }),
          });
        } catch (e) { return fail(e); }
      },
    }),

    /* ==================== Capture SSO Session ==================== */

    legacy('write', 'Save the identity-provider session', {
      schema: {
        name: 'browser_capture_sso',
        description: 'Capture the current browser\'s identity provider session cookies for SSO pass-through reuse. Call this AFTER a successful login to an identity provider (Google, GitHub, Microsoft, etc.) — either via manual login or HITL handoff. The captured cookies will be stored in the vault so future SSO/OAuth logins to any site using this provider complete automatically.',
        parameters: {
          type: 'object',
          properties: {
            ...SESSION_PARAM,
            provider: { type: 'string', description: 'Identity provider being captured: google, github, microsoft, apple, facebook' },
            email: { type: 'string', description: 'Optional: the email/account used for this provider' },
          },
          required: ['sessionId', 'provider'],
        },
      },
      async invoke(ctx: ExecutionContext, inp: ToolInput): Promise<ToolOutput> {
        const authP = authProvider();
        try {
          if (!authP?.saveSSOSession) return err('SSO session storage not configured.');
          const session = sessionFor(ctx, inp);
          const provider = str(inp, 'provider').toLowerCase();
          const email = str(inp, 'email') || undefined;
          if (!ctx.userId) return err('No authenticated user context available to save SSO session.');

          // Map provider to known IdP domains
          const idpDomains: Record<string, string[]> = {
            google: ['accounts.google.com', 'myaccount.google.com', 'google.com', '.google.com'],
            github: ['github.com', '.github.com'],
            microsoft: ['login.microsoftonline.com', 'login.live.com', '.microsoft.com', '.live.com'],
            apple: ['appleid.apple.com', '.apple.com', '.icloud.com'],
            facebook: ['.facebook.com', 'facebook.com'],
          };

          const domains = idpDomains[provider];
          if (!domains) return err(`Unknown identity provider: ${provider}. Supported: google, github, microsoft, apple, facebook`);

          // Get all cookies from the browser context
          const allCookies = await session.context.cookies();

          // Filter to only IdP-relevant cookies
          const idpCookies = allCookies.filter(c =>
            domains.some(d => d.startsWith('.') ? c.domain.endsWith(d) || c.domain === d.slice(1) : c.domain === d || c.domain === '.' + d),
          );

          if (idpCookies.length === 0) {
            return err(`No ${provider} session cookies found in the browser. Make sure you have logged into ${provider} in this browser session first.`);
          }

          const ssoAuth: SSOPassThroughAuth = {
            method: 'sso_passthrough',
            identityProvider: provider,
            email,
            cookies: idpCookies.map(c => ({
              name: c.name,
              value: c.value,
              domain: c.domain,
              path: c.path,
              secure: c.secure,
              httpOnly: c.httpOnly,
              sameSite: c.sameSite as 'Strict' | 'Lax' | 'None',
              expires: c.expires,
            })),
          };

          await authP.saveSSOSession(ssoAuth, ctx.userId);

          return ok({
            success: true,
            provider,
            email,
            cookiesCaptured: idpCookies.length,
            domains: [...new Set(idpCookies.map(c => c.domain))],
            message: `${provider} session captured with ${idpCookies.length} cookies. Future SSO logins using "${provider}" will be automatic.`,
          });
        } catch (e) { return fail(e); }
      },
    }),

  ];
}
