// SPDX-License-Identifier: MIT
/**
 * Tool names every model provider accepts.
 *
 * Action names are dotted (`sw.records.update`). Model providers do not all accept dots: Anthropic and
 * OpenAI allow only letters, digits, `_` and `-`, up to 64 characters, and Gemini wants the name to
 * start with a letter or `_`. A dotted name sent to Anthropic is answered with HTTP 400, and a host
 * that falls back quietly then loses every tool. So an action tool's name is always drawn from the
 * set all of them accept: a letter first, then letters, digits, `_` or `-`, at most 64 in all.
 */

/** The tool-name rule every supported model provider accepts. */
export const PROVIDER_SAFE_TOOL_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/** The longest provider-safe tool name. */
export const MAX_TOOL_NAME_LENGTH = 64;

/** True when every supported model provider accepts `name` as a tool name. */
export function isProviderSafeToolName(name: unknown): name is string {
  return typeof name === 'string' && PROVIDER_SAFE_TOOL_NAME.test(name);
}

/** A short, stable fingerprint (FNV-1a, 32 bits, hex) used to keep shortened names apart. */
function fingerprint(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/**
 * The provider-safe tool name for an action. Dots and any other character outside the safe set
 * become `_` (`sw.records.update` → `sw_records_update`). A name that would not start with a letter
 * gets an `a_` prefix. A name longer than 64 characters is cut and given a fingerprint of the full
 * action name, so two long names stay apart. The same action always gives the same name.
 *
 * Two different actions can still map to one name (`a.b_c` and `a.b.c`); the builders refuse the
 * second one, and a catalogue row can give it a name of its own.
 */
export function actionToolName(action: string): string {
  if (typeof action !== 'string' || action.length === 0) {
    throw new TypeError('actionToolName: the action name must be a non-empty string');
  }
  let name = action.replace(/[^A-Za-z0-9_-]/g, '_');
  if (!/^[A-Za-z]/.test(name)) name = `a_${name}`;
  if (name.length > MAX_TOOL_NAME_LENGTH) {
    const tail = `_${fingerprint(action)}`;
    name = name.slice(0, MAX_TOOL_NAME_LENGTH - tail.length) + tail;
  }
  return name;
}
