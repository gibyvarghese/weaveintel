// SPDX-License-Identifier: MIT
import { describe, it, expect, vi } from 'vitest';
import { weaveContext } from '@weaveintel/core';
import {
  assertModelTextTypable,
  defineUiTool,
  describePendingStep,
  isHostAllowed,
  isPasswordField,
  isUiTool,
  looksLikeSecret,
  resolveCredentialRef,
  UiSafetyRefusal,
  untrustedOutput,
} from './index.js';

const ctx = weaveContext({});

describe('isHostAllowed', () => {
  it('allows exact hosts and wildcard subdomains on the list', () => {
    expect(isHostAllowed('https://app.example.com/x', ['app.example.com'])).toBe(true);
    expect(isHostAllowed('https://a.b.example.org/', ['*.example.org'])).toBe(true);
    expect(isHostAllowed('https://APP.Example.com./', ['app.example.com'])).toBe(true);
  });
  it('refuses hosts off the list, look-alikes, the apex of a wildcard and non-http schemes', () => {
    expect(isHostAllowed('https://evil.example/', ['app.example.com'])).toBe(false);
    expect(isHostAllowed('https://app.example.com.evil.example/', ['app.example.com'])).toBe(false);
    expect(isHostAllowed('https://notexample.org/', ['*.example.org'])).toBe(false);
    expect(isHostAllowed('https://example.org/', ['*.example.org'])).toBe(false);
    expect(isHostAllowed('file:///etc/passwd', undefined)).toBe(false);
    expect(isHostAllowed('javascript:alert(1)', ['app.example.com'])).toBe(false);
    expect(isHostAllowed('not a url', undefined)).toBe(false);
  });
  it('an empty list refuses everything but about:blank; unset allows any http(s)', () => {
    expect(isHostAllowed('https://app.example.com/', [])).toBe(false);
    expect(isHostAllowed('about:blank', [])).toBe(true);
    expect(isHostAllowed('https://anywhere.example/', undefined)).toBe(true);
  });
});

describe('credentials', () => {
  it('recognises password and one-time-code fields, and not ordinary ones', () => {
    expect(isPasswordField({ type: 'password' })).toBe(true);
    expect(isPasswordField({ type: 'text', autocomplete: 'one-time-code' })).toBe(true);
    expect(isPasswordField({ type: 'text', autocomplete: 'username' })).toBe(false);
    expect(isPasswordField(undefined)).toBe(false);
  });
  it('refuses model text into a password field and secret-shaped text anywhere', () => {
    expect(() => assertModelTextTypable('hunter2', { type: 'password' })).toThrow(/password field/);
    expect(() => assertModelTextTypable('sk-abcdefghijklmnopqrstuvwx', { type: 'text' })).toThrow(/looks like a credential/);
    expect(() => assertModelTextTypable('Hello there', { type: 'text' })).not.toThrow();
    expect(looksLikeSecret('-----BEGIN PRIVATE KEY-----')).toBe(true);
    expect(looksLikeSecret('order 12345')).toBe(false);
  });
  it('resolves a reference only through the injected resolver', async () => {
    await expect(resolveCredentialRef(undefined, { ref: 'r1' })).rejects.toThrow(/no credential resolver/);
    const resolveCredential = vi.fn(async ({ ref }: { ref: string }) => (ref === 'r1' ? 's3cret' : undefined));
    await expect(resolveCredentialRef({ resolveCredential }, { ref: 'r1', url: 'https://a.example/' })).resolves.toBe('s3cret');
    await expect(resolveCredentialRef({ resolveCredential }, { ref: 'r2' })).rejects.toThrow(/no credential for reference/);
    expect(resolveCredential).toHaveBeenCalledWith({ ref: 'r1', url: 'https://a.example/' });
  });
});

describe('untrustedOutput', () => {
  it('keeps the data keys and marks the content and metadata untrusted', () => {
    const out = untrustedOutput({ type: 'image', base64: 'AAA' }, { source: 'screen', url: 'https://a.example/' });
    const body = JSON.parse(out.content) as Record<string, unknown>;
    expect(body['type']).toBe('image');
    expect(body['base64']).toBe('AAA');
    expect(body['untrusted']).toMatchObject({ source: 'screen', url: 'https://a.example/' });
    expect(out.metadata).toMatchObject({ untrusted: true, untrustedSource: 'screen' });
  });
});

describe('defineUiTool', () => {
  const make = (safety?: Parameters<typeof defineUiTool>[1], execute = vi.fn(async () => ({ content: 'done' }))) => ({
    execute,
    tool: defineUiTool(
      {
        schema: { name: 'ui_act', description: 'act', parameters: { type: 'object' }, riskLevel: 'external-side-effect' },
        effectOf: (input) => (input.arguments['action'] === 'look' ? 'read-only' : 'external-side-effect'),
        describe: (_c, input) => ({ action: String(input.arguments['action']), target: 'button "Submit"', url: 'https://a.example/form', summary: 'Click Submit on https://a.example/form' }),
        execute,
      },
      safety,
    ),
  });

  it('describes a pending step with the tool, effect, target and page', async () => {
    const { tool } = make();
    expect(isUiTool(tool)).toBe(true);
    const step = await describePendingStep(tool, ctx, { name: 'ui_act', arguments: { action: 'click' } });
    expect(step).toEqual({ tool: 'ui_act', effect: 'external-side-effect', action: 'click', target: 'button "Submit"', url: 'https://a.example/form', summary: 'Click Submit on https://a.example/form' });
    expect(await describePendingStep({ schema: tool.schema, invoke: tool.invoke }, ctx, { name: 'x', arguments: {} })).toBeUndefined();
  });

  it('holds a side-effecting call the host does not confirm, and does not run it', async () => {
    const confirmStep = vi.fn(async () => ({ allow: false as const, reason: 'person said no' }));
    const { tool, execute } = make({ confirmStep });
    const out = await tool.invoke(ctx, { name: 'ui_act', arguments: { action: 'click' } });
    expect(out.isError).toBe(true);
    expect(out.metadata).toMatchObject({ refused: 'held', held: true });
    expect(execute).not.toHaveBeenCalled();
    expect(confirmStep).toHaveBeenCalledWith(expect.objectContaining({ action: 'click', effect: 'external-side-effect' }));
  });

  it('runs a confirmed side effect, and never asks for a read-only call', async () => {
    const confirmStep = vi.fn(() => true);
    const { tool, execute } = make({ confirmStep });
    expect((await tool.invoke(ctx, { name: 'ui_act', arguments: { action: 'click' } })).content).toBe('done');
    expect((await tool.invoke(ctx, { name: 'ui_act', arguments: { action: 'look' } })).content).toBe('done');
    expect(confirmStep).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('turns a refusal thrown inside execute into a tool error with its code', async () => {
    const { tool } = make(undefined, vi.fn(async () => { throw new UiSafetyRefusal('host_not_allowed', 'refused: off host'); }));
    const out = await tool.invoke(ctx, { name: 'ui_act', arguments: { action: 'click' } });
    expect(out.isError).toBe(true);
    expect(out.metadata).toMatchObject({ refused: 'host_not_allowed' });
  });
});
