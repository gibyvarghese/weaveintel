// SPDX-License-Identifier: MIT
/**
 * Small pure helpers the register uses: canonical JSON and its hash, a field-level diff, and JSON merge patch
 * (RFC 7386), which is how a form or a model changes part of a definition without resending all of it.
 */
import { createHash } from 'node:crypto';
import type { DefinitionDiffEntry } from './types.js';

type Plain = null | boolean | number | string | Plain[] | { [k: string]: Plain };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** JSON with object keys sorted at every level and `undefined` dropped, so equal content gives equal text. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(toPlain(value));
}

function toPlain(value: unknown): Plain {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map((v) => (v === undefined ? null : toPlain(v)));
  if (isObject(value)) {
    const out: { [k: string]: Plain } = {};
    for (const k of Object.keys(value).sort()) {
      const v = value[k];
      if (v !== undefined) out[k] = toPlain(v);
    }
    return out;
  }
  return null;
}

/** SHA-256 (hex) of the canonical JSON. */
export function contentHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

/** A deep copy through canonical JSON: drops `undefined`, functions and non-finite numbers. */
export function plainCopy<T>(value: T): T {
  return JSON.parse(canonicalJson(value)) as T;
}

const escapePointer = (s: string): string => s.replace(/~/g, '~0').replace(/\//g, '~1');

/**
 * Field-level differences from `before` to `after`, as JSON pointers. Arrays are compared by position; an array of
 * different length is reported element by element, so a reviewer sees which entries came and went.
 */
export function diffSpecs(before: unknown, after: unknown, path = ''): DefinitionDiffEntry[] {
  const a = toPlain(before);
  const b = toPlain(after);
  if (canonicalJson(a) === canonicalJson(b)) return [];
  if (isObject(a) && isObject(b)) {
    const out: DefinitionDiffEntry[] = [];
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    for (const k of keys) {
      const p = `${path}/${escapePointer(k)}`;
      if (!(k in a)) out.push({ path: p, op: 'add', after: b[k] });
      else if (!(k in b)) out.push({ path: p, op: 'remove', before: a[k] });
      else out.push(...diffSpecs(a[k], b[k], p));
    }
    return out;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const out: DefinitionDiffEntry[] = [];
    const n = Math.max(a.length, b.length);
    for (let i = 0; i < n; i += 1) {
      const p = `${path}/${i}`;
      if (i >= a.length) out.push({ path: p, op: 'add', after: b[i] });
      else if (i >= b.length) out.push({ path: p, op: 'remove', before: a[i] });
      else out.push(...diffSpecs(a[i], b[i], p));
    }
    return out;
  }
  return [{ path: path === '' ? '/' : path, op: 'change', before: a, after: b }];
}

/**
 * Apply a JSON merge patch (RFC 7386): an object merges key by key, `null` removes a key, anything else
 * (arrays included) replaces.
 */
export function mergePatch<T>(target: T, patch: unknown): T {
  if (!isObject(patch)) return plainCopy(patch) as T;
  const base: Record<string, unknown> = isObject(target) ? { ...(target as Record<string, unknown>) } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete base[k];
    else base[k] = mergePatch(base[k], v);
  }
  return base as T;
}

/** Read a dotted path (`caller.name`) from a value. */
export function readPath(source: unknown, path: string): unknown {
  let cur: unknown = source;
  for (const part of path.split('.')) {
    if (!isObject(cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}
