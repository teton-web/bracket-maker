/**
 * Client sync rules (BM-8), pure so they can be unit-tested.
 *
 * Each collection keeps, per user:
 * - `tracked`: the server revision (version + createdAt) and content hash last agreed with
 *   the server for every synced record. createdAt tells a re-created row (version 1 again)
 *   from the row this browser knew.
 * - `changes`: the latest local edit (time + content hash) or explicit delete (hash null)
 *   of a synced record that the server doesn't have yet.
 * - `localOnly`: ids the user chose to keep on this device.
 * - `pending`: records created while signed in that haven't uploaded yet.
 *
 * Conflict rule: last write wins, by edit time. Every upload carries when the edit was
 * made, and the server stores it as `updatedAt` (capped at its own clock). When the
 * server copy has moved past the revision this browser last saw (planned here from the
 * list, or a 409 from a stale write), the client compares the time of its latest local
 * change with the server copy's `updatedAt`: the later one wins and is written to the
 * other side; a tie or an unknown local time goes to the server copy. A local edit to a
 * record that was deleted on another device re-creates it rather than being dropped.
 *
 * Deletes only reach the server when the user deleted the record here (the app records
 * it). A synced record that is simply missing from localStorage (another tab wrote an
 * older list, storage was cleared, a backup replaced it) is downloaded again.
 *
 * localStorage is shared by every account on the browser, so two accounts can hold
 * records with the same id (both restored the same backup). Content another account's
 * bookkeeping holds for an id (`ForeignContent`) is never an edit of this account's
 * record: it isn't uploaded, and this account's copy is downloaded over it only once that
 * account has it on its server.
 */
import { hashRecord } from '@/lib/sync/hash';
import type { SyncSummary } from '@/lib/sync/types';

/** A local record in its serialized (pushable) form. */
export interface LocalItem {
  id: string;
  data: unknown;
  /**
   * Hash of the pre-clamp serialized record when reading legacy local storage
   * shortened an over-long name. Lets sync recognize unchanged tracked copies
   * and queued offline edits without marking records dirty on load.
   */
  legacyHash?: string;
}

/** Identifies one server row: its version, and createdAt to tell a re-created row apart. */
export interface Revision {
  version: number;
  createdAt: string;
}

export interface TrackedItem extends Revision {
  hash: string;
}

export interface LocalChange {
  /** When the change was made (ms since epoch) */
  at: number;
  /** Hash of the edited content, or null for a delete made here */
  hash: string | null;
}

/**
 * Reader schema version recorded alongside rejected cloud revisions.
 * Bump when local validation expands to accept previously rejected records so cached
 * rejections are retried automatically.
 */
export const SYNC_READER_VERSION = 1;

export interface RejectedRemote extends Revision {
  /** Reader version that rejected this server revision */
  readerVersion: number;
}

export interface CollectionSyncState {
  tracked: Record<string, TrackedItem>;
  changes: Record<string, LocalChange>;
  localOnly: string[];
  pending: string[];
  /** Guest record ids this account has already imported into its own working copy */
  imported?: string[];
  /** Legacy unhashed pending record ids awaiting owner confirmation before account import */
  legacyPending?: string[];
  /** Legacy unhashed pending record ids that the owner chose to keep local on this device */
  legacyDeclined?: string[];
  /** Server revisions rejected by the local reader, keyed by record id */
  rejected?: Record<string, RejectedRemote>;
}

/**
 * Whether `hash` is content another account on this browser holds for record `id`:
 * 'synced' (what that account last agreed with its server, so overwriting it loses
 * nothing), 'unsynced' (that account's edit, not uploaded yet), or null.
 */
export type ForeignContent = (id: string, hash: string) => 'synced' | 'unsynced' | null;

export function emptyCollectionState(): CollectionSyncState {
  return { tracked: {}, changes: {}, localOnly: [], pending: [] };
}

export function revisionOf(record: Revision): Revision {
  return { version: record.version, createdAt: record.createdAt };
}

/**
 * Same server row and version. An empty createdAt (bookkeeping saved before revisions
 * had one) matches on version alone until the next sync records the real one.
 */
export function sameRevision(a: Revision, b: Revision): boolean {
  if (a.version !== b.version) return false;
  return a.createdAt === '' || b.createdAt === '' || a.createdAt === b.createdAt;
}

/** Whether `entry` records a local-reader rejection of `remote` at `readerVersion`. */
export function isRejectedRevision(
  entry: RejectedRemote | undefined,
  remote: Revision,
  readerVersion: number = SYNC_READER_VERSION
): boolean {
  return Boolean(entry && entry.readerVersion === readerVersion && sameRevision(entry, remote));
}

export type ConflictWinner = 'local' | 'remote';

/** Last write wins: the later of the local change time and the server's updatedAt. Ties go to the server. */
export function lastWriteWins(localChangedAt: number | undefined, remoteUpdatedAt: string): ConflictWinner {
  if (localChangedAt === undefined) return 'remote';
  const remote = Date.parse(remoteUpdatedAt);
  if (Number.isNaN(remote)) return 'local';
  return localChangedAt > remote ? 'local' : 'remote';
}

/**
 * Rebase tracked and queued change hashes from pre-clamp legacy content hashes to the
 * corresponding clamped content hashes while keeping revisions and edit timestamps intact.
 */
export function rebaseLegacyHashes(
  state: CollectionSyncState,
  local: LocalItem[]
): { state: CollectionSyncState; changed: boolean } {
  let tracked: Record<string, TrackedItem> | null = null;
  let changes: Record<string, LocalChange> | null = null;

  for (const item of local) {
    const legacyHash = item.legacyHash;
    if (legacyHash === undefined) continue;
    const hash = hashRecord(item.data);
    if (hash === legacyHash) continue;

    const trackedEntry = state.tracked[item.id];
    if (trackedEntry && trackedEntry.hash === legacyHash) {
      tracked = tracked ?? { ...state.tracked };
      tracked[item.id] = { ...trackedEntry, hash };
    }

    const changeEntry = state.changes[item.id];
    if (changeEntry && changeEntry.hash === legacyHash) {
      changes = changes ?? { ...state.changes };
      changes[item.id] = { ...changeEntry, hash };
    }
  }

  if (!tracked && !changes) return { state, changed: false };
  return {
    state: {
      ...state,
      ...(tracked ? { tracked } : {}),
      ...(changes ? { changes } : {}),
    },
    changed: true,
  };
}

/**
 * Note local edits of synced and pending records. A change keeps its time while the
 * content stays the same and moves to `now` when the content changes again, so it is
 * always the time of the latest unsynced edit. Recording edits to pending records lets
 * changes made while a first upload is in flight survive once that upload tracks the
 * older hash. Recorded deletes are kept while the record stays gone, including the delete
 * of a pending record not tracked yet: its first upload may be in flight, and the pass
 * that tracks it then deletes it (see `mergeConcurrentNotes`). Another account's copy
 * (`foreign`) is not an edit.
 */
export function noteLocalChanges(
  state: CollectionSyncState,
  local: LocalItem[],
  now: number,
  foreign?: ForeignContent,
  options?: {
    preserveExistingOnly?: boolean;
    preserveReverts?: boolean;
    invalidLocalIds?: ReadonlySet<string>;
  }
): CollectionSyncState {
  const rebased = rebaseLegacyHashes(state, local).state;
  const items = new Map(local.map((item) => [item.id, item]));
  const invalidLocalIds = options?.invalidLocalIds;
  const changes: Record<string, LocalChange> = {};
  for (const [id, tracked] of Object.entries(rebased.tracked)) {
    const previous = rebased.changes[id];
    const item = items.get(id);
    if (!item) {
      if (previous?.hash === null || (invalidLocalIds?.has(id) && previous)) changes[id] = previous;
      continue;
    }
    const hash = hashRecord(item.data);
    const legacyHash = item.legacyHash;
    if (hash === tracked.hash || (legacyHash !== undefined && legacyHash === tracked.hash)) {
      if (options?.preserveReverts && previous) {
        changes[id] =
          previous.hash === hash || (legacyHash !== undefined && previous.hash === legacyHash)
            ? { at: previous.at, hash }
            : { at: now, hash };
      }
      continue;
    }
    if (previous && previous.hash === hash) changes[id] = previous;
    else if (previous && legacyHash !== undefined && previous.hash === legacyHash) {
      changes[id] = { at: previous.at, hash };
    } else if (foreign?.(id, hash) || (legacyHash !== undefined && foreign?.(id, legacyHash))) continue;
    // hash '' is an edit noted by older bookkeeping without its content: keep its time
    else if (previous && previous.hash === '') changes[id] = { at: previous.at, hash };
    else if (!options?.preserveExistingOnly) changes[id] = { at: now, hash };
  }
  for (const [id, change] of Object.entries(rebased.changes)) {
    if (!rebased.tracked[id] && change.hash === null && !items.has(id)) changes[id] = change;
  }
  const pending = rebased.pending.filter(
    (id) => (items.has(id) || Boolean(invalidLocalIds?.has(id))) && !rebased.tracked[id]
  );
  for (const id of pending) {
    const previous = rebased.changes[id];
    const item = items.get(id);
    if (!item) {
      if (previous) changes[id] = previous;
      continue;
    }
    const hash = hashRecord(item.data);
    const legacyHash = item.legacyHash;
    if (previous && previous.hash === hash) changes[id] = previous;
    else if (previous && legacyHash !== undefined && previous.hash === legacyHash) {
      changes[id] = { at: previous.at, hash };
    } else if (foreign?.(id, hash) || (legacyHash !== undefined && foreign?.(id, legacyHash))) continue;
    else if (previous && previous.hash === '') changes[id] = { at: previous.at, hash };
    else if (!options?.preserveExistingOnly) changes[id] = { at: now, hash };
  }
  return { ...rebased, changes, pending };
}

/**
 * Record deletes the user made here, so the next pass deletes the server copies. Covers
 * pending creates too: one may be uploading right now and be tracked when the pass ends.
 * Call it before `noteLocalChanges`, which drops pending ids that are gone.
 */
export function noteLocalDeletes(state: CollectionSyncState, ids: string[], now: number): CollectionSyncState {
  const changes = { ...state.changes };
  for (const id of ids) if (state.tracked[id] || state.pending.includes(id)) changes[id] = { at: now, hash: null };
  const removed = new Set(ids);
  return { ...state, changes, pending: state.pending.filter((id) => !removed.has(id)) };
}

/** Remember records created while signed in, so they upload even after a reload. */
export function notePendingCreates(state: CollectionSyncState, ids: string[]): CollectionSyncState {
  const add = ids.filter((id) => !state.tracked[id] && !state.pending.includes(id));
  return add.length > 0 ? { ...state, pending: [...state.pending, ...add] } : state;
}

/**
 * Combine a finished pass's state with notes taken while it ran. `before` is the state
 * the pass started from and `during` the stored state now (with edits, deletes, creates
 * and Keep-on-this-device choices any tab made meanwhile); notes that are new since
 * `before` are kept on top of `result`. Notes are kept for tracked records (including
 * edits or deletes noted while a pending record's first upload was in flight) and for
 * still-pending creates, and never for content the server copy already has.
 */
export function mergeConcurrentNotes(
  result: CollectionSyncState,
  before: CollectionSyncState,
  during: CollectionSyncState
): CollectionSyncState {
  const pending = result.pending.filter((id) => during.changes[id]?.hash !== null);
  for (const id of during.pending) {
    if (!before.pending.includes(id) && !result.tracked[id] && !pending.includes(id)) pending.push(id);
  }
  const pendingSet = new Set(pending);
  const changes: Record<string, LocalChange> = {};
  for (const [id, change] of Object.entries(result.changes)) {
    const tracked = result.tracked[id];
    if (tracked) {
      if (change.hash !== tracked.hash) changes[id] = change;
    } else if (pendingSet.has(id) && change.hash !== null) {
      changes[id] = change;
    }
  }
  for (const [id, change] of Object.entries(during.changes)) {
    const old = before.changes[id];
    const tracked = result.tracked[id];
    const keepForPending = !tracked && pendingSet.has(id) && change.hash !== null;
    if ((!tracked && !keepForPending) || (old && old.at === change.at && old.hash === change.hash)) continue;
    if (tracked && change.hash === tracked.hash) {
      if (changes[id] && change.at >= changes[id].at) delete changes[id];
      continue;
    }
    const current = changes[id];
    if (!current || change.at >= current.at) changes[id] = change;
  }
  const merged: CollectionSyncState = {
    tracked: result.tracked,
    changes,
    pending,
    localOnly: during.localOnly,
  };
  if (during.imported && during.imported.length > 0) merged.imported = during.imported;
  if (during.legacyPending && during.legacyPending.length > 0) merged.legacyPending = during.legacyPending;
  if (during.legacyDeclined && during.legacyDeclined.length > 0) merged.legacyDeclined = during.legacyDeclined;
  if (result.rejected && Object.keys(result.rejected).length > 0) merged.rejected = result.rejected;
  return merged;
}

export type SyncAction =
  | { kind: 'push'; id: string; base: Revision | null }
  | { kind: 'pull'; id: string }
  | { kind: 'delete-remote'; id: string; base: Revision }
  | { kind: 'delete-local'; id: string }
  | { kind: 'forget'; id: string };

export interface PlanInput {
  local: LocalItem[];
  state: CollectionSyncState;
  remote: SyncSummary[];
  /** Whether an untracked local record should be uploaded as new */
  shouldUpload(id: string): boolean;
  /** Content other accounts on this browser hold */
  foreign?: ForeignContent;
  /**
   * When true, a mismatch on a tracked record only counts as this account's edit when
   * recorded in `state.changes`. Unnoted mismatches (such as guest edits on a shared
   * working copy) are never uploaded; the account's cloud copy is restored instead.
   */
  requireNotedChanges?: boolean;
  /**
   * Ids present in local storage that failed validation (e.g. oversized or unreadable).
   * Never treated as missing, never uploaded, and never overwritten or removed by sync.
   */
  invalidLocalIds?: ReadonlySet<string>;
  /** Local reader version for comparing cached rejected cloud revisions */
  readerVersion?: number;
}

export function planSync({
  local,
  state,
  remote,
  shouldUpload,
  foreign,
  requireNotedChanges,
  invalidLocalIds,
  readerVersion = SYNC_READER_VERSION,
}: PlanInput): SyncAction[] {
  const actions: SyncAction[] = [];
  const localById = new Map(local.map((item) => [item.id, item]));
  const remoteById = new Map(remote.map((record) => [record.id, record]));
  const localOnly = new Set(state.localOnly);
  const ids = new Set([...Object.keys(state.tracked), ...remoteById.keys(), ...localById.keys()]);

  for (const id of ids) {
    if (invalidLocalIds?.has(id)) continue;
    const tracked = state.tracked[id];
    const server = remoteById.get(id);
    const item = localById.get(id);

    if (tracked) {
      const change = state.changes[id];
      const hash = item ? hashRecord(item.data) : null;
      const legacyHash = item?.legacyHash;
      const deletedHere = !item && change?.hash === null;
      const matchesTracked =
        hash !== null && (hash === tracked.hash || (legacyHash !== undefined && legacyHash === tracked.hash));
      const differs = hash !== null && !matchesTracked;
      const notedEdit =
        change !== undefined &&
        (change.hash === hash || (legacyHash !== undefined && change.hash === legacyHash) || change.hash === '');
      const held =
        differs && !notedEdit
          ? (foreign?.(id, hash) ?? (legacyHash !== undefined ? foreign?.(id, legacyHash) : null))
          : null;
      if (held) {
        // Another account's copy (an account switch downloaded it here), not an edit: never
        // send it. Take this account's copy once that account has its own on its server.
        if (!server) actions.push({ kind: 'forget', id });
        else if (held === 'synced') actions.push({ kind: 'pull', id });
        continue;
      }
      if (differs && !notedEdit && requireNotedChanges) {
        // Local content changed without a signed-in edit note for this account: never upload it.
        if (!server) actions.push({ kind: 'forget', id });
        else actions.push({ kind: 'pull', id });
        continue;
      }
      const edited = differs;
      if (server) {
        const base = revisionOf(server);
        if (sameRevision(server, tracked)) {
          // Server unchanged since the last sync: send what changed here
          if (deletedHere) actions.push({ kind: 'delete-remote', id, base });
          else if (!item) actions.push({ kind: 'pull', id }); // missing without a delete: restore it
          else if (edited) actions.push({ kind: 'push', id, base });
        } else if (!(edited || deletedHere) || lastWriteWins(change?.at, server.updatedAt) === 'remote') {
          actions.push({ kind: 'pull', id });
        } else if (item) {
          actions.push({ kind: 'push', id, base });
        } else {
          actions.push({ kind: 'delete-remote', id, base });
        }
      } else if (edited) {
        // Deleted on another device but edited here: keep the edit
        actions.push({ kind: 'push', id, base: null });
      } else if (item) {
        actions.push({ kind: 'delete-local', id });
      } else {
        actions.push({ kind: 'forget', id });
      }
    } else if (server) {
      // New on the server. Skip revisions already rejected by this reader version,
      // a local-only record with the same id, and another account's unsynced edit.
      const held = item
        ? (foreign?.(id, hashRecord(item.data)) ??
            (item.legacyHash !== undefined ? foreign?.(id, item.legacyHash) : null))
        : null;
      if (
        !isRejectedRevision(state.rejected?.[id], server, readerVersion) &&
        !(item && localOnly.has(id)) &&
        held !== 'unsynced'
      ) {
        actions.push({ kind: 'pull', id });
      }
    } else if (item && !localOnly.has(id) && shouldUpload(id)) {
      actions.push({ kind: 'push', id, base: null });
    }
  }
  return actions;
}

/** Untracked local records that the import prompt offers to upload. */
export function importCandidates(
  local: LocalItem[],
  state: CollectionSyncState,
  exclude: ReadonlySet<string>
): string[] {
  const legacyPendingSet = new Set(state.legacyPending ?? []);
  const declinedLegacy = (state.legacyDeclined ?? []).filter((id) => !legacyPendingSet.has(id));
  const skip = new Set([...state.localOnly, ...state.pending, ...(state.imported ?? []), ...declinedLegacy]);
  return local.map((item) => item.id).filter((id) => !state.tracked[id] && !skip.has(id) && !exclude.has(id));
}
