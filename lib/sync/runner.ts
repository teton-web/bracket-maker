import {
  SYNC_READER_VERSION,
  isRejectedRevision,
  lastWriteWins,
  mergeConcurrentNotes,
  noteLocalChanges,
  planSync,
  revisionOf,
  type CollectionSyncState,
  type ForeignContent,
  type LocalItem,
  type RejectedRemote,
  type Revision,
  type SyncAction,
} from '@/lib/sync/engine';
import { hashRecord } from '@/lib/sync/hash';
import type { SyncCollection, SyncRecord, SyncSummary } from '@/lib/sync/types';

/** status 0 means the request never reached the server (offline, DNS, CORS). */
export type ApiResult<T> = { ok: true; value: T } | { ok: false; status: number; record?: SyncRecord | null };

export interface SyncApi {
  list(collection: SyncCollection): Promise<ApiResult<SyncSummary[]>>;
  get(collection: SyncCollection, id: string): Promise<ApiResult<SyncRecord>>;
  /**
   * `base`: the server revision this write replaces (null to create).
   * `editedAt`: when the local edit was made (ms since epoch), stored by the server as updatedAt.
   */
  put(
    collection: SyncCollection,
    id: string,
    data: unknown,
    base: Revision | null,
    editedAt?: number
  ): Promise<ApiResult<SyncRecord>>;
  /** Without `base` the delete is unconditional. */
  remove(collection: SyncCollection, id: string, base?: Revision): Promise<ApiResult<null>>;
}

/** This browser's copy of one collection (localStorage in the app). */
export interface LocalCollection {
  read(): LocalItem[];
  /**
   * Ids of entries present in local storage that failed validation (e.g. oversized or
   * unreadable format). Sync leaves their local copies untouched instead of treating
   * them as missing.
   */
  readInvalidIds?(): ReadonlySet<string>;
  /**
   * Store server copies and drop deleted records. `rejected`: the ids whose data it couldn't
   * use. `saved`: false when the write failed (storage full) and nothing changed.
   */
  apply(changes: { upsert: SyncRecord[]; remove: string[] }): { rejected: string[]; saved: boolean };
}

export type SyncOutcome =
  | 'synced'
  | 'needs-attention'
  | 'unauthorized'
  | 'unavailable'
  | 'offline'
  | 'error'
  | 'cancelled';

export function outcomeForStatus(status: number): Exclude<SyncOutcome, 'synced' | 'needs-attention' | 'cancelled'> {
  if (status === 0) return 'offline';
  if (status === 401 || status === 403) return 'unauthorized';
  if (status === 503) return 'unavailable';
  return 'error';
}

// Stop the pass on these; keep going past a single record's error
const FATAL: ReadonlySet<SyncOutcome> = new Set(['unauthorized', 'unavailable', 'offline', 'cancelled']);

// A write that keeps losing races to other devices is left for the next pass
const MAX_ATTEMPTS = 2;

export interface SyncCollectionInput {
  collection: SyncCollection;
  api: SyncApi;
  local: LocalCollection;
  state: CollectionSyncState;
  /**
   * The stored bookkeeping now, with the notes any tab took since `state` was read. Read
   * again once the list returns and before each record's request, so planning and every
   * upload see edits made while earlier requests were in flight.
   */
  readNotes?(): CollectionSyncState;
  /** Content other accounts on this browser hold (records whose ids collide with theirs) */
  foreign?: ForeignContent;
  /** Only treat recorded signed-in edits as local changes to tracked records */
  requireNotedChanges?: boolean;
  now(): number;
  shouldUpload(id: string): boolean;
  /** False once the user signed out or switched accounts: stop before the next request or write */
  isActive?(): boolean;
  /** Local reader version for tracking rejected server revisions */
  readerVersion?: number;
}

const EMPTY_INVALID_IDS: ReadonlySet<string> = new Set();

/** One sync pass for a collection: list, plan, then push / pull / delete record by record. */
export async function syncCollection(input: SyncCollectionInput): Promise<{ state: CollectionSyncState; outcome: SyncOutcome }> {
  const { collection, api, local, now, foreign, requireNotedChanges } = input;
  const readerVersion = input.readerVersion ?? SYNC_READER_VERSION;
  const active = () => input.isActive?.() ?? true;
  const readInvalidIds = () => local.readInvalidIds?.() ?? EMPTY_INVALID_IDS;
  let state = noteLocalChanges(input.state, local.read(), now(), foreign, {
    preserveExistingOnly: requireNotedChanges,
    invalidLocalIds: readInvalidIds(),
  });

  /**
   * Take the change notes as they are now: an edit made while a request was in flight
   * would otherwise compete with no time (or an older edit's), lose to a newer server
   * copy, and be overwritten by its download. Edits nobody noted yet get the time now.
   */
  const refreshNotes = (items: LocalItem[], invalidLocalIds: ReadonlySet<string>) => {
    const noted = input.readNotes?.();
    if (noted) state = mergeConcurrentNotes(state, input.state, noted);
    state = noteLocalChanges(state, items, now(), foreign, {
      preserveExistingOnly: requireNotedChanges,
      invalidLocalIds,
    });
  };

  if (!active()) return { state, outcome: 'cancelled' };
  const listed = await api.list(collection);
  if (!active()) return { state, outcome: 'cancelled' };
  if (!listed.ok) return { state, outcome: outcomeForStatus(listed.status) };

  const planned = local.read();
  const plannedInvalidIds = readInvalidIds();
  refreshNotes(planned, plannedInvalidIds);

  const remoteById = new Map(listed.value.map((record) => [record.id, record]));
  const rejectedMap = new Map<string, RejectedRemote>();
  if (state.rejected) {
    for (const [id, entry] of Object.entries(state.rejected)) {
      if (remoteById.has(id)) {
        rejectedMap.set(id, entry);
      }
    }
  }

  const actions = planSync({
    local: planned,
    state,
    remote: listed.value,
    shouldUpload: input.shouldUpload,
    foreign,
    requireNotedChanges,
    invalidLocalIds: plannedInvalidIds,
    readerVersion,
  });

  // Track rejected revisions in the pass-owned map during action execution and
  // materialize them onto `state` once at exit to keep bookkeeping linear.
  if (state.rejected) {
    const nextState = { ...state };
    delete nextState.rejected;
    state = nextState;
  }

  const withRejected = (current: CollectionSyncState): CollectionSyncState => {
    if (rejectedMap.size === 0) {
      if (!current.rejected) return current;
      const nextState = { ...current };
      delete nextState.rejected;
      return nextState;
    }
    return { ...current, rejected: Object.fromEntries(rejectedMap) };
  };
  const remoteIds = new Set(remoteById.keys());
  const hasSkippedInvalid = [...plannedInvalidIds].some(
    (id) =>
      Boolean(state.tracked[id]) ||
      remoteIds.has(id) ||
      state.pending.includes(id) ||
      input.shouldUpload(id)
  );
  /** Each local copy as planned. A download replaces only that copy, never an edit made since. */
  const plannedHashes = new Map(planned.map((item) => [item.id, hashRecord(item.data)]));

  const findLocal = (id: string) => local.read().find((item) => item.id === id);
  /** Hash of the local copy right now, null when there is none */
  const localHash = (id: string) => {
    const item = findLocal(id);
    return item ? hashRecord(item.data) : null;
  };
  const matchesTrackedHash = (id: string, trackedHash: string) => {
    const item = findLocal(id);
    if (!item) return false;
    return (
      hashRecord(item.data) === trackedHash ||
      (item.legacyHash !== undefined && item.legacyHash === trackedHash)
    );
  };

  const clearRejected = (id: string) => {
    rejectedMap.delete(id);
  };

  const track = (id: string, revision: Revision, hash: string) => {
    const tracked = { ...state.tracked, [id]: { ...revisionOf(revision), hash } };
    const changes = { ...state.changes };
    if (localHash(id) === hash || changes[id]?.hash === hash) delete changes[id];
    rejectedMap.delete(id);
    state = {
      ...state,
      tracked,
      changes,
      pending: state.pending.filter((pendingId) => pendingId !== id),
    };
  };

  const forget = (id: string) => {
    const tracked = { ...state.tracked };
    const changes = { ...state.changes };
    delete tracked[id];
    delete changes[id];
    state = { ...state, tracked, changes };
  };

  const recordRejected = (id: string, revision: Revision) => {
    forget(id);
    rejectedMap.set(id, { ...revisionOf(revision), readerVersion });
  };

  /**
   * Drop the local copy of a record deleted on the server. If it can't be stored, the
   * record stays tracked so a later pass drops it, rather than uploading it again.
   */
  const dropLocal = (id: string): SyncOutcome => {
    if (readInvalidIds().has(id)) return 'error';
    if (!local.apply({ upsert: [], remove: [id] }).saved) return 'error';
    forget(id);
    return 'synced';
  };

  /**
   * Store the server copy, unless the local record changed since `expectedHash` was read:
   * an edit made while a request was in flight is never overwritten. The edit's change
   * event schedules another pass, which settles it by last write wins.
   */
  const takeServerCopy = (record: SyncRecord, expectedHash: string | null): SyncOutcome => {
    if (!active()) return 'cancelled';
    if (readInvalidIds().has(record.id)) return 'error';
    if (localHash(record.id) !== expectedHash) return 'synced';
    const { rejected, saved } = local.apply({ upsert: [record], remove: [] });
    // Not stored (storage full): keep the revision this browser has, so a later pass
    // downloads it again instead of taking the old copy for this revision
    if (!saved) return 'error';
    if (rejected.includes(record.id)) {
      // Data this version of the app can't read: leave the local copy alone, remember this
      // revision so we don't re-pull it every pass, and surface a needs-attention state.
      recordRejected(record.id, record);
      return 'needs-attention';
    }
    const stored = findLocal(record.id);
    if (stored) track(record.id, record, hashRecord(stored.data));
    return 'synced';
  };

  const push = async (id: string, initialBase: Revision | null): Promise<SyncOutcome> => {
    let base = initialBase;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const item = findLocal(id);
      if (!item) return 'synced';
      const sentHash = hashRecord(item.data);
      const result = await api.put(collection, id, item.data, base, state.changes[id]?.at ?? now());
      if (!active()) return 'cancelled';
      if (result.ok) {
        track(id, result.value, sentHash);
        return 'synced';
      }
      if (result.status !== 409 || !result.record) return outcomeForStatus(result.status);
      if (localHash(id) !== sentHash) return 'synced'; // edited again meanwhile: next pass
      if (lastWriteWins(state.changes[id]?.at, result.record.updatedAt) === 'remote') {
        return takeServerCopy(result.record, sentHash);
      }
      base = revisionOf(result.record); // local wins: retry against the revision just compared
    }
    return 'synced';
  };

  const deleteRemote = async (id: string, initialBase: Revision): Promise<SyncOutcome> => {
    let base = initialBase;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const result = await api.remove(collection, id, base);
      if (!active()) return 'cancelled';
      if (result.ok || result.status === 404) {
        forget(id);
        return 'synced';
      }
      if (result.status !== 409 || !result.record) return outcomeForStatus(result.status);
      if (findLocal(id)) return 'synced'; // the record came back here meanwhile: next pass
      if (lastWriteWins(state.changes[id]?.at, result.record.updatedAt) === 'remote') {
        return takeServerCopy(result.record, null);
      }
      base = revisionOf(result.record); // the delete is newer: retry, still conditional
    }
    return 'synced';
  };

  const run = async (action: SyncAction): Promise<SyncOutcome> => {
    switch (action.kind) {
      case 'push':
        return push(action.id, action.base);
      case 'pull': {
        // Compared with the copy as planned, not as it is now: the record may have been
        // edited while earlier records synced
        const result = await api.get(collection, action.id);
        if (!active()) return 'cancelled';
        if (result.ok) return takeServerCopy(result.value, plannedHashes.get(action.id) ?? null);
        if (result.status === 404) {
          // Deleted since the list: drop an unchanged local copy, keep anything else for the next pass
          clearRejected(action.id);
          const tracked = state.tracked[action.id];
          if (tracked && matchesTrackedHash(action.id, tracked.hash)) return dropLocal(action.id);
          return 'synced';
        }
        return outcomeForStatus(result.status);
      }
      case 'delete-remote':
        return deleteRemote(action.id, action.base);
      case 'delete-local': {
        // Only an unchanged copy; an edit made since planning is uploaded by the next pass
        const tracked = state.tracked[action.id];
        if (tracked && matchesTrackedHash(action.id, tracked.hash)) return dropLocal(action.id);
        return 'synced';
      }
      case 'forget':
        forget(action.id);
        return 'synced';
    }
  };

  let outcome: SyncOutcome = 'synced';
  for (const action of actions) {
    if (!active()) return { state: withRejected(state), outcome: 'cancelled' };
    refreshNotes(local.read(), readInvalidIds());
    const result = await run(action);
    if (result === 'synced') continue;
    if (result === 'needs-attention') {
      if (outcome === 'synced') outcome = 'needs-attention';
      continue;
    }
    outcome = result;
    if (FATAL.has(result)) break;
  }
  if (outcome === 'synced' && hasSkippedInvalid) {
    outcome = 'error';
  }
  let hasActiveRejected = false;
  for (const [id, entry] of rejectedMap) {
    const server = remoteById.get(id);
    if (server && isRejectedRevision(entry, server, readerVersion)) {
      hasActiveRejected = true;
      break;
    }
  }
  if (outcome === 'synced' && hasActiveRejected) {
    outcome = 'needs-attention';
  }
  if (active()) {
    const noted = input.readNotes?.();
    if (noted) state = mergeConcurrentNotes(state, input.state, noted);
  }
  return { state: withRejected(state), outcome };
}
