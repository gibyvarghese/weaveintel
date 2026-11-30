// SPDX-License-Identifier: MIT
/**
 * Whether computer use can actually run here: something must take screenshots and something must perform actions.
 * The probe is synchronous and side-effect free (it looks at the platform, the environment and the PATH; it never
 * starts a program), like `isBrowserAutomationAvailable()` in `@weaveintel/tools-browser`.
 */
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';

export interface ComputerUseProbeOptions {
  /** An injected screenshot implementation (a VM or sandbox driver) counts as a screen. */
  screenshot?: unknown;
  /** An injected action implementation counts as a pair of hands. */
  performAction?: unknown;
  /** For tests: the platform to probe. Default: `process.platform`. */
  platform?: NodeJS.Platform;
  /** For tests: the environment to probe (`PATH`, `DISPLAY`). Default: `process.env`. */
  env?: Record<string, string | undefined>;
}

export interface ComputerUseAvailability {
  readonly available: boolean;
  /** What takes screenshots, or `null` when nothing does. */
  readonly screenshot: 'injected' | 'scrot' | 'screencapture' | null;
  /** What performs clicks and typing, or `null` when nothing does. */
  readonly actions: 'injected' | 'xdotool' | null;
  /** Why it is not available, in a sentence. */
  readonly reason?: string;
}

function onPath(program: string, env: Record<string, string | undefined>): boolean {
  const dirs = (env['PATH'] ?? '').split(delimiter).filter(Boolean);
  return dirs.some((dir) => existsSync(join(dir, program)));
}

/** Probe what computer use would run on, and say why not when it cannot. */
export function probeComputerUse(opts: ComputerUseProbeOptions = {}): ComputerUseAvailability {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;

  let screenshot: ComputerUseAvailability['screenshot'] = null;
  if (typeof opts.screenshot === 'function') screenshot = 'injected';
  else if (platform === 'linux' && env['DISPLAY'] && onPath('scrot', env)) screenshot = 'scrot';
  else if (platform === 'darwin' && onPath('screencapture', env)) screenshot = 'screencapture';

  let actions: ComputerUseAvailability['actions'] = null;
  if (typeof opts.performAction === 'function') actions = 'injected';
  else if (platform === 'linux' && env['DISPLAY'] && onPath('xdotool', env)) actions = 'xdotool';

  if (screenshot && actions) return { available: true, screenshot, actions };
  const missing = [
    ...(screenshot ? [] : ['nothing takes screenshots (inject screenshot, or run on Linux with DISPLAY and scrot)']),
    ...(actions ? [] : ['nothing performs actions (inject performAction, or run on Linux with DISPLAY and xdotool)']),
  ];
  return { available: false, screenshot, actions, reason: missing.join('; ') };
}

/** Whether computer use can run here (both screenshots and actions). */
export function isComputerUseAvailable(opts: ComputerUseProbeOptions = {}): boolean {
  return probeComputerUse(opts).available;
}
