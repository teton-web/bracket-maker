/**
 * Client sync rules (BM-8), pure so they can be unit-tested.
 *
 * Each collection keeps, per user, the version and content hash last agreed with the
 * server for every synced record (`tracked`), when a local edit or delete of a synced
 * record was first seen (`changedAt`), and the ids the user chose to keep local-only.
 *
 * Conflict rule: last write wins, by edit time. Every upload carries when the edit was
 * made, and the server stores it as `updatedAt` (capped at its own clock). When the
 * server copy has moved past the version this browser last saw (planned here from the
 * list, or a 409 from a stale write), the client compares its local change time
 * (`changedAt`) with the server copy's `updatedAt`: the later edit wins and is written
 * to the other side; a tie or an unknown local time goes to the server copy. A local
 * edit to a record that was deleted on another device re-creates it rather than being
 * dropped.
 */
import { hashRecord } from '@/lib/sync/hash';
import type { SyncSummary } from '@/lib/sync/types';

/** A local record in its serialized (pushable) form. */
export interface LocalItem {
  id: string;
  data: unknown;
}

export interface TrackedItem {
  version: number;
  hash: string;
}

export interface CollectionSyncState {
  tracked: Record<string, TrackedItem>;
  changedAt: Record<string, number>;
  localOnly: string[];
}

export function emptyCollectionState(): CollectionSyncState {
  return { tracked: {}, changedAt: {}, localOnly: [] };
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
 * Record when local edits and deletes of synced records were first seen. An entry is
 * kept until the record is back in step with the server, so the time is the earliest
 * unsynced change.
 */
export function noteLocalChanges(state: CollectionSyncState, local: LocalItem[], now: number): CollectionSyncState {
  const hashes = new Map(local.map((item) => [item.id, hashRecord(item.data)]));
  const changedAt: Record<string, number> = {};
  for (const [id, tracked] of Object.entries(state.tracked)) {
    const hash = hashes.get(id);
    if (hash === tracked.hash) continue;
    changedAt[id] = state.changedAt[id] ?? now;
  }
  return { ...state, changedAt };
}

export type SyncAction =
  | { kind: 'push'; id: string; baseVersion: number | null }
  | { kind: 'pull'; id: string }
  | { kind: 'delete-remote'; id: string; baseVersion: number }
  | { kind: 'delete-local'; id: string }
  | { kind: 'forget'; id: string };

export interface PlanInput {
  local: LocalItem[];
  state: CollectionSyncState;
  remote: SyncSummary[];
  /** Whether an untracked local record should be uploaded as new */
  shouldUpload(id: string): boolean;
}

export function planSync({ local, state, remote, shouldUpload }: PlanInput): SyncAction[] {
  const actions: SyncAction[] = [];
  const localById = new Map(local.map((item) => [item.id, item]));
  const remoteById = new Map(remote.map((record) => [record.id, record]));
  const localOnly = new Set(state.localOnly);
  const ids = new Set([...Object.keys(state.tracked), ...remoteById.keys(), ...localById.keys()]);

  for (const id of ids) {
    const tracked = state.tracked[id];
    const server = remoteById.get(id);
    const item = localById.get(id);

    if (tracked) {
      const dirty = !item || hashRecord(item.data) !== tracked.hash;
      if (server) {
        if (server.version === tracked.version) {
          // Server unchanged since the last sync: send whatever changed here
          if (!item) actions.push({ kind: 'delete-remote', id, baseVersion: server.version });
          else if (dirty) actions.push({ kind: 'push', id, baseVersion: server.version });
        } else if (!dirty || lastWriteWins(state.changedAt[id], server.updatedAt) === 'remote') {
          actions.push({ kind: 'pull', id });
        } else if (item) {
          actions.push({ kind: 'push', id, baseVersion: server.version });
        } else {
          actions.push({ kind: 'delete-remote', id, baseVersion: server.version });
        }
      } else if (item && dirty) {
        // Deleted on another device but edited here: keep the edit
        actions.push({ kind: 'push', id, baseVersion: null });
      } else if (item) {
        actions.push({ kind: 'delete-local', id });
      } else {
        actions.push({ kind: 'forget', id });
      }
    } else if (server) {
      // New on the server. A local-only record with the same id is left alone.
      if (!(item && localOnly.has(id))) actions.push({ kind: 'pull', id });
    } else if (item && !localOnly.has(id) && shouldUpload(id)) {
      actions.push({ kind: 'push', id, baseVersion: null });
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
  const localOnly = new Set(state.localOnly);
  return local
    .map((item) => item.id)
    .filter((id) => !state.tracked[id] && !localOnly.has(id) && !exclude.has(id));
}
