import {
  importCandidates,
  mergeConcurrentNotes,
  noteLocalChanges,
  noteLocalDeletes,
  notePendingCreates,
} from '@/lib/sync/engine';
import {
  contentHeldByOtherUsers,
  idsSyncedByOtherUsers,
  loadSyncMeta,
  saveSyncMeta,
  type MetaStorage,
  type SyncMeta,
} from '@/lib/sync/meta';
import { syncCollection, type LocalCollection, type SyncApi, type SyncOutcome } from '@/lib/sync/runner';
import { SYNC_COLLECTIONS, type SyncCollection } from '@/lib/sync/types';

/**
 * One signed-in user's sync in one browser tab (BM-8). The per-user bookkeeping in
 * localStorage is the only copy: every change is read-modify-write against storage, so
 * notes made in any tab (edits, deletes, new records, import choices) are seen by every
 * other tab. Passes run under a lock shared by the user's tabs (Web Locks in the app),
 * so two tabs never sync the same account at once. Other accounts' bookkeeping tells
 * their copies of colliding ids apart from this user's edits (`contentHeldByOtherUsers`).
 */
export interface SyncSessionDeps {
  storage: MetaStorage;
  userId: string;
  api: SyncApi;
  locals: Record<SyncCollection, LocalCollection>;
  /** Ids already in this browser when this tab's session started (import prompt candidates) */
  baseline: Record<SyncCollection, ReadonlySet<string>>;
  now(): number;
  /** False once the user signed out or switched accounts */
  isActive(): boolean;
  /** Run `pass` exclusively among this user's tabs */
  withLock<T>(pass: () => Promise<T>): Promise<T>;
}

export interface ImportOffer {
  tournaments: number;
  playerLists: number;
}

function load(deps: SyncSessionDeps): SyncMeta {
  return loadSyncMeta(deps.storage, deps.userId);
}

function save(deps: SyncSessionDeps, meta: SyncMeta) {
  try {
    saveSyncMeta(deps.storage, deps.userId, meta);
  } catch (error) {
    console.error('Could not save sync state:', error);
  }
}

function update(deps: SyncSessionDeps, change: (meta: SyncMeta) => SyncMeta): SyncMeta {
  const next = change(load(deps));
  save(deps, next);
  return next;
}

/** Records already in this browser at sign-in that the import prompt would offer. */
export function importCandidateIds(deps: SyncSessionDeps, collection: SyncCollection, meta = load(deps)): string[] {
  return importCandidates(
    deps.locals[collection].read(),
    meta.collections[collection],
    idsSyncedByOtherUsers(deps.storage, deps.userId, collection)
  ).filter((id) => deps.baseline[collection].has(id));
}

/** The import offer, or null when the user answered already or there is nothing to offer. */
export function importOffer(deps: SyncSessionDeps): ImportOffer | null {
  const meta = load(deps);
  if (meta.importChoice !== null) return null;
  const offer = {
    tournaments: importCandidateIds(deps, 'tournaments', meta).length,
    playerLists: importCandidateIds(deps, 'player-lists', meta).length,
  };
  return offer.tournaments + offer.playerLists > 0 ? offer : null;
}

/** Keep this browser's pre-sign-in records local (and remember that for this user). */
export function keepLocal(deps: SyncSessionDeps): void {
  update(deps, (meta) => {
    let next: SyncMeta = { ...meta, importChoice: 'declined' };
    for (const collection of SYNC_COLLECTIONS) {
      const state = next.collections[collection];
      const localOnly = [...new Set([...state.localOnly, ...importCandidateIds(deps, collection, next)])];
      next = { ...next, collections: { ...next.collections, [collection]: { ...state, localOnly } } };
    }
    return next;
  });
}

export function importAll(deps: SyncSessionDeps): void {
  update(deps, (meta) => ({ ...meta, importChoice: 'imported' }));
}

/** At session start: a remembered "Keep on this device" also covers records from later guest sessions. */
export function applyRememberedChoice(deps: SyncSessionDeps): void {
  if (load(deps).importChoice === 'declined') keepLocal(deps);
}

/** Note a local change event (edits, deletes the user made, records created while signed in). */
export function recordLocalChange(deps: SyncSessionDeps, collection: SyncCollection, deleted: string[] = []): void {
  update(deps, (meta) => {
    const now = deps.now();
    const items = deps.locals[collection].read();
    // Deletes first, while a deleted pending record is still listed as pending: its first
    // upload may be in flight, and without the note the pass that tracks it would leave it
    // to be downloaded again (noteLocalChanges drops pending ids that are gone)
    let state = meta.collections[collection];
    if (deleted.length > 0) state = noteLocalDeletes(state, deleted, now);
    state = noteLocalChanges(state, items, now, contentHeldByOtherUsers(deps.storage, deps.userId, collection));
    const created = items
      .map((item) => item.id)
      .filter((id) => !deps.baseline[collection].has(id) && !state.tracked[id] && !state.localOnly.includes(id));
    state = notePendingCreates(state, created);
    return { ...meta, collections: { ...meta.collections, [collection]: state } };
  });
}

export function syncedTournamentIds(deps: SyncSessionDeps): Set<string> {
  return new Set(Object.keys(load(deps).collections.tournaments.tracked));
}

/**
 * One pass over both collections. Each collection starts from the stored state, and the
 * result is merged with whatever any tab noted while it ran before it is stored.
 */
export async function runSyncPass(deps: SyncSessionDeps): Promise<SyncOutcome> {
  return deps.withLock(async () => {
    let outcome: SyncOutcome = 'synced';
    for (const collection of SYNC_COLLECTIONS) {
      if (!deps.isActive()) return 'cancelled';
      const exclude = idsSyncedByOtherUsers(deps.storage, deps.userId, collection);
      const before = load(deps).collections[collection];
      const result = await syncCollection({
        collection,
        api: deps.api,
        local: deps.locals[collection],
        state: before,
        readNotes: () => load(deps).collections[collection],
        foreign: contentHeldByOtherUsers(deps.storage, deps.userId, collection),
        now: deps.now,
        isActive: deps.isActive,
        shouldUpload: (id) => {
          const meta = load(deps);
          return (
            !exclude.has(id) &&
            (meta.importChoice === 'imported' ||
              !deps.baseline[collection].has(id) ||
              meta.collections[collection].pending.includes(id))
          );
        },
      });
      update(deps, (meta) => ({
        ...meta,
        collections: {
          ...meta.collections,
          [collection]: mergeConcurrentNotes(result.state, before, meta.collections[collection]),
        },
      }));
      if (result.outcome === 'cancelled') return 'cancelled';
      if (result.outcome !== 'synced') {
        outcome = result.outcome;
        if (outcome !== 'error') break;
      }
    }
    return outcome;
  });
}
