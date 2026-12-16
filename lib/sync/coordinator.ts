import {
  importCandidates,
  mergeConcurrentNotes,
  noteLocalChanges,
  noteLocalDeletes,
  notePendingCreates,
  rebaseLegacyHashes,
  type CollectionSyncState,
  type RejectedRemote,
} from '@/lib/sync/engine';
import {
  contentHeldByOtherUsers,
  idsOwnedByOtherUsers,
  loadSyncMeta,
  saveSyncMeta,
  type MetaStorage,
  type SyncMeta,
} from '@/lib/sync/meta';
import { syncCollection, type LocalCollection, type SyncApi, type SyncOutcome } from '@/lib/sync/runner';
import { SYNC_COLLECTIONS, type SyncCollection, type SyncRecord } from '@/lib/sync/types';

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
  /**
   * Separate guest working copies in localStorage. When provided, import candidates are
   * read from guest storage and copied into this account's `locals` upon explicit import,
   * keeping guest edits isolated from the account's working copy.
   */
  guestLocals?: Record<SyncCollection, Pick<LocalCollection, 'read'>>;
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

type SessionRejectedMap = Record<SyncCollection, Record<string, RejectedRemote>>;

/**
 * In-memory fallback for rejected cloud revisions when persisting sync metadata fails
 * (e.g. storage quota). Keyed by storage instance and user id so a rejected revision is
 * fetched once per session without affecting other accounts or normal persistence.
 */
const sessionRejectedByStorage = new WeakMap<MetaStorage, Map<string, SessionRejectedMap>>();

function cloneRejected(rejected: Record<string, RejectedRemote> | undefined): Record<string, RejectedRemote> {
  if (!rejected) return {};
  const copy: Record<string, RejectedRemote> = {};
  for (const [id, entry] of Object.entries(rejected)) {
    copy[id] = { ...entry };
  }
  return copy;
}

function getSessionRejected(storage: MetaStorage, userId: string): SessionRejectedMap | undefined {
  return sessionRejectedByStorage.get(storage)?.get(userId);
}

function clearSessionRejected(storage: MetaStorage, userId: string): void {
  const byUser = sessionRejectedByStorage.get(storage);
  if (!byUser) return;
  byUser.delete(userId);
  if (byUser.size === 0) sessionRejectedByStorage.delete(storage);
}

function setSessionRejected(storage: MetaStorage, userId: string, meta: SyncMeta): void {
  const tournaments = cloneRejected(meta.collections.tournaments.rejected);
  const playerLists = cloneRejected(meta.collections['player-lists'].rejected);
  if (Object.keys(tournaments).length === 0 && Object.keys(playerLists).length === 0) {
    clearSessionRejected(storage, userId);
    return;
  }
  let byUser = sessionRejectedByStorage.get(storage);
  if (!byUser) {
    byUser = new Map();
    sessionRejectedByStorage.set(storage, byUser);
  }
  byUser.set(userId, { tournaments, 'player-lists': playerLists });
}

function load(deps: SyncSessionDeps): SyncMeta {
  const meta = loadSyncMeta(deps.storage, deps.userId);
  const cached = getSessionRejected(deps.storage, deps.userId);
  if (!cached) return meta;
  let changed = false;
  const collections = { ...meta.collections };
  for (const collection of SYNC_COLLECTIONS) {
    const fallback = cached[collection];
    if (Object.keys(fallback).length === 0) continue;
    collections[collection] = {
      ...collections[collection],
      rejected: { ...(collections[collection].rejected ?? {}), ...cloneRejected(fallback) },
    };
    changed = true;
  }
  return changed ? { ...meta, collections } : meta;
}

function save(deps: SyncSessionDeps, meta: SyncMeta) {
  try {
    saveSyncMeta(deps.storage, deps.userId, meta);
    clearSessionRejected(deps.storage, deps.userId);
  } catch (error) {
    setSessionRejected(deps.storage, deps.userId, meta);
    console.error('Could not save sync state:', error);
  }
}

function update(deps: SyncSessionDeps, change: (meta: SyncMeta) => SyncMeta): SyncMeta {
  const next = change(load(deps));
  save(deps, next);
  return next;
}

function legacyPendingCandidateIds(
  deps: SyncSessionDeps,
  collection: SyncCollection,
  meta: SyncMeta
): string[] {
  const legacy = meta.collections[collection].legacyPending;
  if (!legacy || legacy.length === 0) return [];
  const legacySet = new Set(legacy);
  const source = deps.guestLocals ? deps.guestLocals[collection] : deps.locals[collection];
  return importCandidates(
    source.read(),
    meta.collections[collection],
    idsOwnedByOtherUsers(deps.storage, deps.userId, collection)
  ).filter((id) => legacySet.has(id));
}

/** Records already in this browser at sign-in that the import prompt would offer. */
export function importCandidateIds(deps: SyncSessionDeps, collection: SyncCollection, meta = load(deps)): string[] {
  if (meta.importChoice !== null) {
    return legacyPendingCandidateIds(deps, collection, meta);
  }
  const source = deps.guestLocals ? deps.guestLocals[collection] : deps.locals[collection];
  const legacySet = new Set(meta.collections[collection].legacyPending ?? []);
  return importCandidates(
    source.read(),
    meta.collections[collection],
    idsOwnedByOtherUsers(deps.storage, deps.userId, collection)
  ).filter((id) => deps.baseline[collection].has(id) || legacySet.has(id));
}

/** The import offer, or null when the user answered already (with no pending legacy confirmations) or there is nothing to offer. */
export function importOffer(deps: SyncSessionDeps): ImportOffer | null {
  const meta = load(deps);
  const offer = {
    tournaments: importCandidateIds(deps, 'tournaments', meta).length,
    playerLists: importCandidateIds(deps, 'player-lists', meta).length,
  };
  return offer.tournaments + offer.playerLists > 0 ? offer : null;
}

/** Keep this browser's pre-sign-in records local (and remember that for this user). */
export function keepLocal(deps: SyncSessionDeps): void {
  update(deps, (meta) => {
    let next: SyncMeta = { ...meta, importChoice: meta.importChoice ?? 'declined' };
    for (const collection of SYNC_COLLECTIONS) {
      const state = next.collections[collection];
      const candidates = importCandidateIds(deps, collection, meta);
      const candidateSet = new Set(candidates);
      const legacySet = new Set(state.legacyPending ?? []);
      const declinedLegacy = candidates.filter((id) => legacySet.has(id));
      const localOnly = [...new Set([...state.localOnly, ...candidates])];
      const remainingLegacy = (state.legacyPending ?? []).filter((id) => !candidateSet.has(id));
      const legacyDeclined = [...new Set([...(state.legacyDeclined ?? []), ...declinedLegacy])];
      const updatedState: CollectionSyncState = { ...state, localOnly };
      if (remainingLegacy.length > 0) updatedState.legacyPending = remainingLegacy;
      else delete updatedState.legacyPending;
      if (legacyDeclined.length > 0) updatedState.legacyDeclined = legacyDeclined;
      else delete updatedState.legacyDeclined;
      next = { ...next, collections: { ...next.collections, [collection]: updatedState } };
    }
    return next;
  });
}

function toImportRecord(id: string, data: unknown): SyncRecord {
  const name =
    data && typeof data === 'object' && 'name' in data && typeof (data as { name?: unknown }).name === 'string'
      ? (data as { name: string }).name
      : id;
  return { id, name, data, version: 0, updatedAt: '', createdAt: '' };
}

export function importAll(deps: SyncSessionDeps): boolean {
  const initial = load(deps);
  const importedByCollection: Partial<Record<SyncCollection, string[]>> = {};

  for (const collection of SYNC_COLLECTIONS) {
    const candidateIds = importCandidateIds(deps, collection, initial);
    if (candidateIds.length === 0) continue;
    if (deps.guestLocals) {
      const candidateSet = new Set(candidateIds);
      const existingIds = new Set(deps.locals[collection].read().map((item) => item.id));
      const toCopy = deps.guestLocals[collection]
        .read()
        .filter((item) => candidateSet.has(item.id) && !existingIds.has(item.id))
        .map((item) => toImportRecord(item.id, item.data));
      if (toCopy.length > 0) {
        const applied = deps.locals[collection].apply({ upsert: toCopy, remove: [] });
        if (!applied.saved) return false;
      }
    }
    importedByCollection[collection] = candidateIds;
  }

  update(deps, (meta) => {
    let next: SyncMeta = { ...meta, importChoice: meta.importChoice ?? 'imported' };
    for (const collection of SYNC_COLLECTIONS) {
      const ids = importedByCollection[collection];
      if (!ids || ids.length === 0) continue;
      const idSet = new Set(ids);
      let state = notePendingCreates(next.collections[collection], ids);
      const imported = [...new Set([...(state.imported ?? []), ...ids])];
      const remainingLegacy = (state.legacyPending ?? []).filter((id) => !idSet.has(id));
      const remainingDeclinedLegacy = (state.legacyDeclined ?? []).filter((id) => !idSet.has(id));
      state = { ...state, imported };
      if (remainingLegacy.length > 0) state.legacyPending = remainingLegacy;
      else delete state.legacyPending;
      if (remainingDeclinedLegacy.length > 0) state.legacyDeclined = remainingDeclinedLegacy;
      else delete state.legacyDeclined;
      next = { ...next, collections: { ...next.collections, [collection]: state } };
    }
    return next;
  });
  return true;
}

/** At session start: a remembered "Keep on this device" also covers records from later guest sessions. */
export function applyRememberedChoice(deps: SyncSessionDeps): void {
  if (load(deps).importChoice !== 'declined') return;
  update(deps, (meta) => {
    if (meta.importChoice !== 'declined') return meta;
    let next: SyncMeta = meta;
    for (const collection of SYNC_COLLECTIONS) {
      const state = next.collections[collection];
      const legacySet = new Set(state.legacyPending ?? []);
      const source = deps.guestLocals ? deps.guestLocals[collection] : deps.locals[collection];
      const regularCandidates = importCandidates(
        source.read(),
        state,
        idsOwnedByOtherUsers(deps.storage, deps.userId, collection)
      ).filter((id) => deps.baseline[collection].has(id) && !legacySet.has(id));
      if (regularCandidates.length === 0) continue;
      const localOnly = [...new Set([...state.localOnly, ...regularCandidates])];
      next = { ...next, collections: { ...next.collections, [collection]: { ...state, localOnly } } };
    }
    return next;
  });
}

/** Note a local change event (edits, deletes the user made, records created while signed in). */
export function recordLocalChange(deps: SyncSessionDeps, collection: SyncCollection, deleted: string[] = []): void {
  update(deps, (meta) => {
    const now = deps.now();
    const items = deps.locals[collection].read();
    const invalidLocalIds = deps.locals[collection].readInvalidIds?.();
    const hasDedicatedWorkingCopy = Boolean(deps.guestLocals);
    const ownedByOthers = hasDedicatedWorkingCopy
      ? null
      : idsOwnedByOtherUsers(deps.storage, deps.userId, collection);
    const foreign = hasDedicatedWorkingCopy
      ? undefined
      : contentHeldByOtherUsers(deps.storage, deps.userId, collection);
    // Deletes first, while a deleted pending record is still listed as pending: its first
    // upload may be in flight, and without the note the pass that tracks it would leave it
    // to be downloaded again (noteLocalChanges drops pending ids that are gone)
    let state = meta.collections[collection];
    if (deleted.length > 0) state = noteLocalDeletes(state, deleted, now);
    const created = items
      .map((item) => item.id)
      .filter(
        (id) =>
          (hasDedicatedWorkingCopy || meta.importChoice === 'imported' ? true : !deps.baseline[collection].has(id)) &&
          !state.tracked[id] &&
          !state.localOnly.includes(id) &&
          !state.legacyPending?.includes(id) &&
          (hasDedicatedWorkingCopy || !state.legacyDeclined?.includes(id)) &&
          !ownedByOthers?.has(id)
      );
    state = notePendingCreates(state, created);
    state = noteLocalChanges(state, items, now, foreign, {
      preserveReverts: true,
      invalidLocalIds,
    });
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
      const hasDedicatedWorkingCopy = Boolean(deps.guestLocals);
      const exclude = hasDedicatedWorkingCopy
        ? null
        : idsOwnedByOtherUsers(deps.storage, deps.userId, collection);
      const foreign = hasDedicatedWorkingCopy
        ? undefined
        : contentHeldByOtherUsers(deps.storage, deps.userId, collection);
      const initialItems = deps.locals[collection].read();
      if (initialItems.some((item) => item.legacyHash !== undefined)) {
        update(deps, (meta) => {
          const rebased = rebaseLegacyHashes(meta.collections[collection], initialItems);
          if (!rebased.changed) return meta;
          return {
            ...meta,
            collections: { ...meta.collections, [collection]: rebased.state },
          };
        });
      }
      const before = load(deps).collections[collection];
      const result = await syncCollection({
        collection,
        api: deps.api,
        local: deps.locals[collection],
        state: before,
        readNotes: () => load(deps).collections[collection],
        foreign,
        requireNotedChanges: true,
        now: deps.now,
        isActive: deps.isActive,
        shouldUpload: (id) => {
          const meta = load(deps);
          const state = meta.collections[collection];
          if (
            exclude?.has(id) ||
            state.localOnly.includes(id) ||
            state.legacyPending?.includes(id)
          ) {
            return false;
          }
          if (state.pending.includes(id)) return true;
          if (hasDedicatedWorkingCopy) return true;
          if (state.legacyDeclined?.includes(id)) return false;
          return meta.importChoice === 'imported' || !deps.baseline[collection].has(id);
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
      if (result.outcome === 'needs-attention') {
        if (outcome === 'synced') outcome = 'needs-attention';
      } else if (result.outcome !== 'synced') {
        outcome = result.outcome;
        if (outcome !== 'error') break;
      }
    }
    return outcome;
  });
}
