// SPDX-License-Identifier: MIT
/**
 * Where definitions are kept: the store port, an in-memory store, and the row shape a database adapter writes.
 *
 * The store is deliberately dumb. It reads and writes rows for one tenant at a time and refuses a definition write
 * that names a stale revision; every rule (what may be published, who may approve) lives in the register above it.
 * A host implements the port over its own tables (for a governed platform, through its own data plane, so row-level
 * security and audit apply) and proves it with `runDefinitionStoreContract`.
 */
import type { DefinitionKind, DefinitionRecord, DefinitionStatus, DefinitionVersion } from './types.js';
import { plainCopy } from './util.js';

/** Filters for listing definitions. */
export interface DefinitionListFilter {
  readonly kind?: DefinitionKind;
  readonly status?: DefinitionStatus | readonly DefinitionStatus[];
}

/** The store port. Every call is scoped to one tenant; a store never returns another tenant's rows. */
export interface DefinitionStore {
  getDefinition(tenantId: string, kind: DefinitionKind, key: string): Promise<DefinitionRecord | null>;
  listDefinitions(tenantId: string, filter?: DefinitionListFilter): Promise<DefinitionRecord[]>;
  /** Insert a new definition. Resolves false when `(tenantId, kind, key)` is already taken. */
  insertDefinition(record: DefinitionRecord): Promise<boolean>;
  /**
   * Replace a definition when its stored revision is `expectedRevision`. Resolves false otherwise (someone else
   * wrote in between), and writes nothing.
   */
  updateDefinition(record: DefinitionRecord, expectedRevision: number): Promise<boolean>;
  /** Remove a definition and every version of it. */
  deleteDefinition(tenantId: string, definitionId: string): Promise<void>;
  getVersion(tenantId: string, definitionId: string, version: number): Promise<DefinitionVersion | null>;
  /** Every version, newest first. */
  listVersions(tenantId: string, definitionId: string): Promise<DefinitionVersion[]>;
  /** Insert a version, or replace the one with the same `(definitionId, version)`. */
  putVersion(version: DefinitionVersion): Promise<void>;
  /**
   * Run `fn` as one unit (a database transaction). Optional: without it the register runs the steps one after
   * another, writing the definition (which claims its revision) before the version.
   */
  transaction?<T>(fn: (store: DefinitionStore) => Promise<T>): Promise<T>;
}

/** An in-memory store. Rows are copied in and out, so callers cannot change stored rows by accident. */
export function createInMemoryDefinitionStore(): DefinitionStore & { readonly size: () => { definitions: number; versions: number } } {
  const defs = new Map<string, DefinitionRecord>(); // id -> record
  const versions = new Map<string, DefinitionVersion>(); // `${definitionId}#${version}` -> version
  const statusIn = (s: DefinitionStatus, f: DefinitionListFilter['status']): boolean =>
    f === undefined || (typeof f === 'string' ? f === s : (f as readonly string[]).includes(s));

  const store: DefinitionStore & { readonly size: () => { definitions: number; versions: number } } = {
    async getDefinition(tenantId, kind, key) {
      for (const d of defs.values()) if (d.tenantId === tenantId && d.kind === kind && d.key === key) return plainCopy(d);
      return null;
    },
    async listDefinitions(tenantId, filter = {}) {
      return [...defs.values()]
        .filter((d) => d.tenantId === tenantId && (filter.kind === undefined || d.kind === filter.kind) && statusIn(d.status, filter.status))
        .sort((a, b) => (a.kind === b.kind ? a.key.localeCompare(b.key) : a.kind.localeCompare(b.kind)))
        .map((d) => plainCopy(d));
    },
    async insertDefinition(record) {
      for (const d of defs.values()) if (d.tenantId === record.tenantId && d.kind === record.kind && d.key === record.key) return false;
      if (defs.has(record.id)) return false;
      defs.set(record.id, plainCopy(record));
      return true;
    },
    async updateDefinition(record, expectedRevision) {
      const cur = defs.get(record.id);
      if (!cur || cur.tenantId !== record.tenantId || cur.revision !== expectedRevision) return false;
      defs.set(record.id, plainCopy(record));
      return true;
    },
    async deleteDefinition(tenantId, definitionId) {
      const cur = defs.get(definitionId);
      if (!cur || cur.tenantId !== tenantId) return;
      defs.delete(definitionId);
      for (const [k, v] of versions) if (v.definitionId === definitionId) versions.delete(k);
    },
    async getVersion(tenantId, definitionId, version) {
      const v = versions.get(`${definitionId}#${version}`);
      return v && v.tenantId === tenantId ? plainCopy(v) : null;
    },
    async listVersions(tenantId, definitionId) {
      return [...versions.values()]
        .filter((v) => v.tenantId === tenantId && v.definitionId === definitionId)
        .sort((a, b) => b.version - a.version)
        .map((v) => plainCopy(v));
    },
    async putVersion(version) {
      const owner = defs.get(version.definitionId);
      if (owner && owner.tenantId !== version.tenantId) throw new Error('A version must belong to its definition’s tenant.');
      versions.set(`${version.definitionId}#${version.version}`, plainCopy(version));
    },
    size: () => ({ definitions: defs.size, versions: versions.size }),
  };
  return store;
}

// ---------------------------------------------------------------------------------------------------------------
// Rows for a database adapter
// ---------------------------------------------------------------------------------------------------------------

/** A column of the two tables, described as data so a host can register the tables through its own dictionary. */
export interface DefinitionColumn {
  readonly name: string;
  readonly type: 'id' | 'text' | 'integer' | 'json' | 'timestamp' | 'choice';
  readonly required: boolean;
  readonly choices?: readonly string[];
  readonly description: string;
}

/** The definition table's columns. */
export const DEFINITION_COLUMNS: readonly DefinitionColumn[] = [
  { name: 'id', type: 'id', required: true, description: 'Row id.' },
  { name: 'tenant_id', type: 'text', required: true, description: 'The workspace that owns it.' },
  { name: 'kind', type: 'choice', required: true, choices: ['agent', 'skill'], description: 'Agent or skill.' },
  { name: 'key', type: 'text', required: true, description: 'Unique per tenant and kind.' },
  { name: 'name', type: 'text', required: true, description: 'From the latest version.' },
  { name: 'description', type: 'text', required: true, description: 'Model-facing purpose, from the latest version.' },
  { name: 'status', type: 'choice', required: true, choices: ['draft', 'live', 'paused', 'retired'], description: 'Where it stands.' },
  { name: 'live_version', type: 'integer', required: false, description: 'The version that runs.' },
  { name: 'draft_version', type: 'integer', required: false, description: 'The open draft or version in review.' },
  { name: 'latest_version', type: 'integer', required: true, description: 'Highest version number used.' },
  { name: 'owner', type: 'text', required: false, description: 'Accountable owner.' },
  { name: 'created_by', type: 'text', required: true, description: 'Who created it.' },
  { name: 'created_at', type: 'timestamp', required: true, description: 'When it was created.' },
  { name: 'updated_at', type: 'timestamp', required: true, description: 'When it last changed.' },
  { name: 'revision', type: 'integer', required: true, description: 'Bumped on every write (concurrent edits are refused).' },
];

/** The version table's columns. */
export const DEFINITION_VERSION_COLUMNS: readonly DefinitionColumn[] = [
  { name: 'id', type: 'id', required: true, description: 'Row id.' },
  { name: 'definition_id', type: 'text', required: true, description: 'The definition.' },
  { name: 'tenant_id', type: 'text', required: true, description: 'The workspace that owns it.' },
  { name: 'kind', type: 'choice', required: true, choices: ['agent', 'skill'], description: 'Agent or skill.' },
  { name: 'key', type: 'text', required: true, description: 'The definition key.' },
  { name: 'version', type: 'integer', required: true, description: 'Unique per definition.' },
  { name: 'state', type: 'choice', required: true, choices: ['draft', 'review', 'live', 'retired', 'rolled_back', 'discarded'], description: 'Where it stands.' },
  { name: 'spec', type: 'json', required: true, description: 'The content.' },
  { name: 'content_hash', type: 'text', required: true, description: 'SHA-256 of the canonical spec.' },
  { name: 'based_on', type: 'integer', required: false, description: 'The version it was started from.' },
  { name: 'author', type: 'text', required: true, description: 'Who last saved it.' },
  { name: 'editors', type: 'json', required: true, description: 'Everyone who saved it (list); none of them may approve it.' },
  { name: 'source', type: 'choice', required: true, choices: ['person', 'assistant', 'pack', 'import'], description: 'How it was written.' },
  { name: 'diff', type: 'json', required: true, description: 'Field-level change from based_on.' },
  { name: 'created_at', type: 'timestamp', required: true, description: 'When it was started.' },
  { name: 'updated_at', type: 'timestamp', required: true, description: 'When it last changed.' },
  { name: 'submitted_at', type: 'timestamp', required: false, description: 'When it was submitted for review.' },
  { name: 'published_at', type: 'timestamp', required: false, description: 'When it went live.' },
  { name: 'published_by', type: 'text', required: false, description: 'Who published it.' },
  { name: 'approved_by', type: 'json', required: true, description: 'Who approved it (list).' },
  { name: 'note', type: 'text', required: false, description: 'Why it changed.' },
];

type Row = Record<string, unknown>;
const json = (v: unknown): string => JSON.stringify(v);
const parse = (v: unknown, fallback: unknown): unknown => {
  if (typeof v !== 'string') return v ?? fallback;
  try {
    return JSON.parse(v);
  } catch {
    return fallback;
  }
};
const int = (v: unknown): number | null => (v === null || v === undefined || v === '' ? null : Number(v));
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const ts = (v: unknown): string | null => (v instanceof Date ? v.toISOString() : str(v));

/** A definition as a row (snake_case columns, JSON as text). */
export function definitionToRow(d: DefinitionRecord): Row {
  return {
    id: d.id, tenant_id: d.tenantId, kind: d.kind, key: d.key, name: d.name, description: d.description, status: d.status,
    live_version: d.liveVersion, draft_version: d.draftVersion, latest_version: d.latestVersion, owner: d.owner,
    created_by: d.createdBy, created_at: d.createdAt, updated_at: d.updatedAt, revision: d.revision,
  };
}

/** A row back into a definition. */
export function definitionFromRow(r: Row): DefinitionRecord {
  return {
    id: String(r['id']), tenantId: String(r['tenant_id']), kind: r['kind'] as DefinitionKind, key: String(r['key']),
    name: String(r['name'] ?? ''), description: String(r['description'] ?? ''), status: r['status'] as DefinitionStatus,
    liveVersion: int(r['live_version']), draftVersion: int(r['draft_version']), latestVersion: Number(r['latest_version'] ?? 0),
    owner: str(r['owner']), createdBy: String(r['created_by'] ?? ''), createdAt: ts(r['created_at']) ?? '', updatedAt: ts(r['updated_at']) ?? '',
    revision: Number(r['revision'] ?? 0),
  };
}

/** A version as a row (snake_case columns, JSON as text). */
export function versionToRow(v: DefinitionVersion): Row {
  return {
    id: v.id, definition_id: v.definitionId, tenant_id: v.tenantId, kind: v.kind, key: v.key, version: v.version, state: v.state,
    spec: json(v.spec), content_hash: v.contentHash, based_on: v.basedOn, author: v.author, editors: json(v.editors), source: v.source, diff: json(v.diff),
    created_at: v.createdAt, updated_at: v.updatedAt, submitted_at: v.submittedAt, published_at: v.publishedAt,
    published_by: v.publishedBy, approved_by: json(v.approvedBy), note: v.note,
  };
}

/** A row back into a version. JSON columns may arrive as text or already parsed. */
export function versionFromRow(r: Row): DefinitionVersion {
  return {
    id: String(r['id']), definitionId: String(r['definition_id']), tenantId: String(r['tenant_id']), kind: r['kind'] as DefinitionKind,
    key: String(r['key']), version: Number(r['version']), state: r['state'] as DefinitionVersion['state'],
    spec: parse(r['spec'], {}) as DefinitionVersion['spec'], contentHash: String(r['content_hash'] ?? ''), basedOn: int(r['based_on']),
    author: String(r['author'] ?? ''), editors: parse(r['editors'], []) as string[], source: (r['source'] as DefinitionVersion['source']) ?? 'person',
    diff: parse(r['diff'], []) as DefinitionVersion['diff'], createdAt: ts(r['created_at']) ?? '', updatedAt: ts(r['updated_at']) ?? '',
    submittedAt: ts(r['submitted_at']), publishedAt: ts(r['published_at']), publishedBy: str(r['published_by']),
    approvedBy: parse(r['approved_by'], []) as string[], note: str(r['note']),
  };
}
