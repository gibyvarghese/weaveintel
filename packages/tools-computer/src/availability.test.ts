// SPDX-License-Identifier: MIT
import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isComputerUseAvailable, probeComputerUse } from './index.js';

function binDir(...programs: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'cua-bin-'));
  for (const p of programs) {
    writeFileSync(join(dir, p), '#!/bin/sh\n');
    chmodSync(join(dir, p), 0o755);
  }
  return dir;
}

describe('isComputerUseAvailable', () => {
  it('is available with an injected screen and hands, on any platform', () => {
    const opts = { screenshot: async () => '', performAction: async () => {}, platform: 'win32' as const, env: {} };
    expect(isComputerUseAvailable(opts)).toBe(true);
    expect(probeComputerUse(opts)).toMatchObject({ screenshot: 'injected', actions: 'injected' });
  });
  it('is available on Linux with DISPLAY, scrot and xdotool on PATH', () => {
    const env = { PATH: binDir('scrot', 'xdotool'), DISPLAY: ':0' };
    expect(probeComputerUse({ platform: 'linux', env })).toEqual({ available: true, screenshot: 'scrot', actions: 'xdotool' });
  });
  it('is not available on Linux without DISPLAY, or without xdotool', () => {
    expect(isComputerUseAvailable({ platform: 'linux', env: { PATH: binDir('scrot', 'xdotool') } })).toBe(false);
    const noHands = probeComputerUse({ platform: 'linux', env: { PATH: binDir('scrot'), DISPLAY: ':0' } });
    expect(noHands).toMatchObject({ available: false, screenshot: 'scrot', actions: null });
    expect(noHands.reason).toMatch(/performs actions/);
  });
  it('is not available on macOS without injected actions (screencapture alone only looks)', () => {
    const r = probeComputerUse({ platform: 'darwin', env: { PATH: binDir('screencapture') } });
    expect(r).toMatchObject({ available: false, screenshot: 'screencapture', actions: null });
    expect(isComputerUseAvailable({ platform: 'darwin', env: { PATH: binDir('screencapture') }, performAction: async () => {} })).toBe(true);
  });
});
