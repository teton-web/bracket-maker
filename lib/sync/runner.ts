import { lastWriteWins, noteLocalChanges, planSync, type CollectionSyncState, type LocalItem, type SyncAction } from '@/lib/sync/engine';
import { hashRecord } from '@/lib/sync/hash';
import type { SyncCollection, SyncRecord, SyncSummary } from '@/lib/sync/types';

/** status 0 means the request never reached the server (offline, DNS, CORS). */
export type ApiResult<T> = { ok: true; value: T } | { ok: false; status: number; record?: SyncRecord | null };

export interface SyncApi {
  list(collection: SyncCollection): Promise<ApiResult<SyncSummary[]>>;
  get(collection: SyncCollection, id: string): Promise<ApiResult<SyncRecord>>;
  /** `editedAt`: when the local edit was made (ms since epoch), stored by the server as updatedAt */
  put(
    collection: SyncCollection,
    id: string,
    data: unknown,
    baseVersion: number | null,
    editedAt?: number
  ): Promise<ApiResult<SyncRecord>>;
  remove(collection: SyncCollection, id: string, baseVersion?: number): Promise<ApiResult<null>>;
}

/** This browser's copy of one collection (localStorage in the app). */
export interface LocalCollection {
  read(): LocalItem[];
  /** Store server copies and drop deleted records. Returns the ids whose data it couldn't use. */
  apply(changes: { upsert: SyncRecord[]; remove: string[] }): { rejected: string[] };
}

export type SyncOutcome = 'synced' | 'unauthorized' | 'unavailable' | 'offline' | 'error';

export function outcomeForStatus(status: number): Exclude<SyncOutcome, 'synced'> {
  if (status === 0) return 'offline';
  if (status === 401) return 'unauthorized';
  if (status === 503) return 'unavailable';
  return 'error';
}

// Stop the pass on these; keep going past a single record's error
const FATAL: ReadonlySet<SyncOutcome> = new Set(['unauthorized', 'unavailable', 'offline']);

export interface SyncCollectionInput {
  collection: SyncCollection;
  api: SyncApi;
  local: LocalCollection;
  state: CollectionSyncState;
  now(): number;
  shouldUpload(id: string): boolean;
}

/** One sync pass for a collection: list, plan, then push / pull / delete record by record. */
export async function syncCollection(input: SyncCollectionInput): Promise<{ state: CollectionSyncState; outcome: SyncOutcome }> {
  const { collection, api, local, now } = input;
  let state = noteLocalChanges(input.state, local.read(), now());

  const listed = await api.list(collection);
  if (!listed.ok) return { state, outcome: outcomeForStatus(listed.status) };

  const findLocal = (id: string) => local.read().find((item) => item.id === id);

  const track = (id: string, version: number, hash: string) => {
    const tracked = { ...state.tracked, [id]: { version, hash } };
    const changedAt = { ...state.changedAt };
    const current = findLocal(id);
    if (current && hashRecord(current.data) === hash) delete changedAt[id];
    state = { ...state, tracked, changedAt };
  };

  const forget = (id: string) => {
    const tracked = { ...state.tracked };
    const changedAt = { ...state.changedAt };
    delete tracked[id];
    delete changedAt[id];
    state = { ...state, tracked, changedAt };
  };

  const takeServerCopy = (record: SyncRecord) => {
    const { rejected } = local.apply({ upsert: [record], remove: [] });
    if (rejected.includes(record.id)) {
      // Data this version of the app can't read: leave the local copy alone
      forget(record.id);
      return;
    }
    const stored = findLocal(record.id);
    if (stored) track(record.id, record.version, hashRecord(stored.data));
  };

  const push = async (id: string, baseVersion: number | null, retry = true): Promise<SyncOutcome> => {
    const item = findLocal(id);
    if (!item) return 'synced';
    const result = await api.put(collection, id, item.data, baseVersion, state.changedAt[id] ?? now());
    if (result.ok) {
      track(id, result.value.version, hashRecord(item.data));
      return 'synced';
    }
    if (result.status === 409 && result.record) {
      if (lastWriteWins(state.changedAt[id], result.record.updatedAt) === 'local' && retry) {
        return push(id, result.record.version, false);
      }
      takeServerCopy(result.record);
      return 'synced';
    }
    return outcomeForStatus(result.status);
  };

  const run = async (action: SyncAction): Promise<SyncOutcome> => {
    switch (action.kind) {
      case 'push':
        return push(action.id, action.baseVersion);
      case 'pull': {
        const result = await api.get(collection, action.id);
        if (result.ok) {
          takeServerCopy(result.value);
          return 'synced';
        }
        if (result.status === 404) {
          // Deleted since the list: drop an unchanged local copy, keep an edited one for the next pass
          const tracked = state.tracked[action.id];
          const item = findLocal(action.id);
          if (tracked && item && hashRecord(item.data) === tracked.hash) {
            local.apply({ upsert: [], remove: [action.id] });
            forget(action.id);
          }
          return 'synced';
        }
        return outcomeForStatus(result.status);
      }
      case 'delete-remote': {
        const result = await api.remove(collection, action.id, action.baseVersion);
        if (result.ok || result.status === 404) {
          forget(action.id);
          return 'synced';
        }
        if (result.status === 409 && result.record) {
          if (lastWriteWins(state.changedAt[action.id], result.record.updatedAt) === 'local') {
            const forced = await api.remove(collection, action.id);
            if (forced.ok || forced.status === 404) {
              forget(action.id);
              return 'synced';
            }
            return outcomeForStatus(forced.status);
          }
          takeServerCopy(result.record);
          return 'synced';
        }
        return outcomeForStatus(result.status);
      }
      case 'delete-local':
        local.apply({ upsert: [], remove: [action.id] });
        forget(action.id);
        return 'synced';
      case 'forget':
        forget(action.id);
        return 'synced';
    }
  };

  let outcome: SyncOutcome = 'synced';
  const actions = planSync({ local: local.read(), state, remote: listed.value, shouldUpload: input.shouldUpload });
  for (const action of actions) {
    const result = await run(action);
    if (result === 'synced') continue;
    outcome = result;
    if (FATAL.has(result)) break;
  }
  return { state, outcome };
}
