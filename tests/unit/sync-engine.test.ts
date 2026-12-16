import { describe, expect, test } from 'bun:test';
import {
  SYNC_READER_VERSION,
  emptyCollectionState,
  importCandidates,
  isRejectedRevision,
  lastWriteWins,
  mergeConcurrentNotes,
  noteLocalChanges,
  noteLocalDeletes,
  notePendingCreates,
  planSync,
  type CollectionSyncState,
  type ForeignContent,
} from '@/lib/sync/engine';
import { canonicalJson, hashRecord } from '@/lib/sync/hash';
import { createMemorySyncStore } from '@/lib/sync/memory-store';
import {
  bindPendingRecord,
  contentHeldByOtherUsers,
  emptySyncMeta,
  hiddenGuestIdsForUser,
  idsOwnedByOtherUsers,
  idsSyncedByOtherUsers,
  loadSyncMeta,
  parseSyncMeta,
  syncMetaKey,
  type MetaStorage,
} from '@/lib/sync/meta';
import { storageKeyFor } from '@/lib/storage';
import { syncCollection, type LocalCollection, type SyncApi } from '@/lib/sync/runner';
import {
  localPlayerListsFor,
  migrateLegacyAccountStorage,
  serializeTournament,
  tournamentsFromRecords,
} from '@/lib/sync/local-data';
import { MAX_NAME_LENGTH, MAX_PLAYER_LIST_PLAYERS } from '@/lib/validators';
import type { SyncSummary } from '@/lib/sync/types';
import { depsFor, inProcessApi, playerListData, tournamentData } from './helpers/sync';

// WCP bm-8: client sync rules. Last write wins by the latest edit time; ties go to the server copy.

const T0 = Date.parse('2026-11-29T10:00:00.000Z');
const C0 = new Date(T0).toISOString();

function summary(id: string, version: number, updatedAt = T0, createdAt = C0): SyncSummary {
  return { id, name: id, version, updatedAt: new Date(updatedAt).toISOString(), createdAt };
}

function tracked(entries: Record<string, { version: number; data: unknown; createdAt?: string }>, extra: Partial<CollectionSyncState> = {}) {
  const state = emptyCollectionState();
  for (const [id, { version, data, createdAt = C0 }] of Object.entries(entries)) {
    state.tracked[id] = { version, createdAt, hash: hashRecord(data) };
  }
  return { ...state, ...extra };
}

describe('hashRecord', () => {
  test('ignores key order and undefined fields, but not values', () => {
    expect(canonicalJson({ b: 1, a: [1, { d: 2, c: undefined }] })).toBe('{"a":[1,{"d":2}],"b":1}');
    expect(hashRecord({ a: 1, b: 2 })).toBe(hashRecord({ b: 2, a: 1 }));
    expect(hashRecord({ a: 1 })).not.toBe(hashRecord({ a: 2 }));
    expect(hashRecord(tournamentData('t1'))).toBe(hashRecord(JSON.parse(JSON.stringify(tournamentData('t1')))));
  });
});

describe('lastWriteWins', () => {
  test('the later edit wins and ties go to the server copy', () => {
    expect(lastWriteWins(T0 + 1, C0)).toBe('local');
    expect(lastWriteWins(T0 - 1, C0)).toBe('remote');
    expect(lastWriteWins(T0, C0)).toBe('remote');
    expect(lastWriteWins(undefined, C0)).toBe('remote');
    expect(lastWriteWins(T0, 'not a date')).toBe('local');
  });
});

describe('noteLocalChanges', () => {
  test('keeps the time of the latest edit, and recorded deletes, until back in step', () => {
    const a = tournamentData('a');
    const b = tournamentData('b');
    let state = tracked({ a: { version: 1, data: a }, b: { version: 1, data: b } });

    state = noteLocalChanges(state, [{ id: 'a', data: { ...a, name: 'edit 1' } }, { id: 'b', data: b }], T0);
    expect(state.changes.a.at).toBe(T0);
    // Same content later: keeps its time. New content: the time moves (Codex BM-8 review)
    state = noteLocalChanges(state, [{ id: 'a', data: { ...a, name: 'edit 1' } }, { id: 'b', data: b }], T0 + 5);
    expect(state.changes.a.at).toBe(T0);
    state = noteLocalChanges(state, [{ id: 'a', data: { ...a, name: 'edit 2' } }, { id: 'b', data: b }], T0 + 9);
    expect(state.changes.a.at).toBe(T0 + 9);

    // A record that is just missing isn't a change; a delete the user made is
    state = noteLocalChanges(state, [{ id: 'a', data: { ...a, name: 'edit 2' } }], T0 + 10);
    expect(state.changes.b).toBeUndefined();
    state = noteLocalDeletes(state, ['b'], T0 + 11);
    expect(state.changes.b).toEqual({ at: T0 + 11, hash: null });
    state = noteLocalChanges(state, [{ id: 'a', data: a }], T0 + 12);
    expect(state.changes).toEqual({ b: { at: T0 + 11, hash: null } });
  });

  test('pending creates are kept only while local and not yet synced', () => {
    let state = notePendingCreates(emptyCollectionState(), ['n1', 'n2']);
    expect(state.pending).toEqual(['n1', 'n2']);
    expect(notePendingCreates(state, ['n1'])).toBe(state);
    state = noteLocalChanges(state, [{ id: 'n1', data: {} }], T0);
    expect(state.pending).toEqual(['n1']);
    expect(noteLocalDeletes(state, ['n1'], T0).pending).toEqual([]);
  });

  test("another account's copy of a shared id is not noted as an edit (Codex PR #7 second review)", () => {
    const data = tournamentData('t');
    const theirs = { ...data, name: "another account's copy" };
    const foreign: ForeignContent = (id, hash) => (id === 't' && hash === hashRecord(theirs) ? 'synced' : null);
    const state = tracked({ t: { version: 1, data } });
    expect(noteLocalChanges(state, [{ id: 't', data: theirs }], T0, foreign).changes).toEqual({});
    // Anything else is still an edit here, and so is this account's own earlier note of that content
    const edited = { ...data, name: 'edited' };
    expect(noteLocalChanges(state, [{ id: 't', data: edited }], T0, foreign).changes).toEqual({ t: { at: T0, hash: hashRecord(edited) } });
    const own = { ...state, changes: { t: { at: T0 - 5, hash: hashRecord(theirs) } } };
    expect(noteLocalChanges(own, [{ id: 't', data: theirs }], T0, foreign).changes).toEqual(own.changes);
  });

  test('a delete of a pending record is kept while it stays gone, even before it is tracked (Codex PR #7 review)', () => {
    const deleted = noteLocalDeletes(notePendingCreates(emptyCollectionState(), ['n1']), ['n1'], T0);
    expect(noteLocalChanges(deleted, [], T0 + 5).changes).toEqual({ n1: { at: T0, hash: null } });
    // Back again (same id): no longer deleted
    expect(noteLocalChanges(deleted, [{ id: 'n1', data: {} }], T0 + 5).changes).toEqual({});
  });

  test('preserveReverts keeps an explicit revert note when content returns to the tracked hash', () => {
    const a = tournamentData('a', 'Version A');
    const b = tournamentData('a', 'Version B');
    const base = tracked({ a: { version: 1, data: a } });

    // Unedited record matching tracked hash still gets no change note
    expect(noteLocalChanges(base, [{ id: 'a', data: a }], T0, undefined, { preserveReverts: true }).changes).toEqual({});

    // Edit A -> B, then revert B -> A: revert note is recorded and keeps its timestamp across later calls
    let state = noteLocalChanges(base, [{ id: 'a', data: b }], T0 + 10, undefined, { preserveReverts: true });
    expect(state.changes.a).toEqual({ at: T0 + 10, hash: hashRecord(b) });

    state = noteLocalChanges(state, [{ id: 'a', data: a }], T0 + 20, undefined, { preserveReverts: true });
    expect(state.changes.a).toEqual({ at: T0 + 20, hash: hashRecord(a) });

    state = noteLocalChanges(state, [{ id: 'a', data: a }], T0 + 30, undefined, { preserveReverts: true });
    expect(state.changes.a).toEqual({ at: T0 + 20, hash: hashRecord(a) });

    // If an in-flight upload of B finishes, mergeConcurrentNotes preserves the revert note for A
    const uploadedB = { ...base, tracked: { a: { version: 2, createdAt: C0, hash: hashRecord(b) } }, changes: {} };
    const before = { ...base, changes: { a: { at: T0 + 10, hash: hashRecord(b) } } };
    expect(mergeConcurrentNotes(uploadedB, before, state).changes.a).toEqual({ at: T0 + 20, hash: hashRecord(a) });

    // If no upload changed the tracked hash, mergeConcurrentNotes clears the matching revert note
    expect(mergeConcurrentNotes(base, before, state).changes).toEqual({});

    // If a later edit brings the content back to the newly tracked hash B, the older A note is cleared
    const reEditedToB = { ...base, changes: { a: { at: T0 + 40, hash: hashRecord(b) } } };
    const withPendingRevert = { ...uploadedB, changes: { a: { at: T0 + 20, hash: hashRecord(a) } } };
    expect(mergeConcurrentNotes(withPendingRevert, before, reEditedToB).changes).toEqual({});
  });

  test('keeps legacy tracked and change hashes aligned with raw storage while legacyHash is present', () => {
    const unclamped = tournamentData('a', 'A'.repeat(MAX_NAME_LENGTH + 30));
    const clamped = tournamentData('a', 'A'.repeat(MAX_NAME_LENGTH));
    const base = tracked({ a: { version: 2, createdAt: C0, data: unclamped } });

    const afterLegacyRead = noteLocalChanges(
      base,
      [{ id: 'a', data: clamped, legacyHash: hashRecord(unclamped) }],
      T0 + 10
    );
    expect(afterLegacyRead.changes).toEqual({});
    expect(afterLegacyRead.tracked.a).toEqual({
      version: 2,
      createdAt: C0,
      hash: hashRecord(unclamped),
    });

    const editedRaw = tournamentData('a', 'B'.repeat(MAX_NAME_LENGTH + 30));
    const editedClamped = tournamentData('a', 'B'.repeat(MAX_NAME_LENGTH));
    const withQueuedEdit = {
      ...base,
      changes: { a: { at: T0 + 5, hash: hashRecord(editedRaw) } },
    };
    const afterQueuedLegacyRead = noteLocalChanges(
      withQueuedEdit,
      [{ id: 'a', data: editedClamped, legacyHash: hashRecord(editedRaw) }],
      T0 + 20,
      undefined,
      { preserveExistingOnly: true }
    );
    expect(afterQueuedLegacyRead.changes.a).toEqual({
      at: T0 + 5,
      hash: hashRecord(editedRaw),
    });
  });
});

describe('mergeConcurrentNotes', () => {
  test('keeps edits, deletes and creates made while a pass ran', () => {
    const data = tournamentData('t');
    const before = tracked({ t: { version: 1, data }, u: { version: 1, data } }, { pending: ['n'] });
    // During the pass: t deleted, a new record m created, a list kept local
    let during = noteLocalDeletes(before, ['t'], T0 + 5);
    during = notePendingCreates(during, ['m']);
    during = { ...during, localOnly: ['g'] };
    // The pass uploaded n and changed nothing else
    const result = { ...before, tracked: { ...before.tracked, n: { version: 1, createdAt: C0, hash: 'h' } }, pending: [] };
    const merged = mergeConcurrentNotes(result, before, during);
    expect(merged.changes).toEqual({ t: { at: T0 + 5, hash: null } });
    expect(merged.pending).toEqual(['m']);
    expect(merged.localOnly).toEqual(['g']);
    expect(merged.tracked.n).toBeDefined();
  });

  test('a delete of a record that was uploading during the pass is kept', () => {
    const before = notePendingCreates(emptyCollectionState(), ['n']);
    const during = noteLocalDeletes(before, ['n'], T0 + 5);
    const result = { ...before, tracked: { n: { version: 1, createdAt: C0, hash: 'h' } }, pending: [] };
    const merged = mergeConcurrentNotes(result, before, during);
    expect(merged.changes.n).toEqual({ at: T0 + 5, hash: null });
    expect(planSync({ local: [], state: merged, remote: [summary('n', 1)], shouldUpload: () => true })).toEqual([
      { kind: 'delete-remote', id: 'n', base: { version: 1, createdAt: C0 } },
    ]);
  });

  test('notes the pass already settled are not brought back', () => {
    const data = tournamentData('t');
    const before = tracked({ t: { version: 1, data } }, { changes: { t: { at: T0, hash: 'x' } } });
    const result = { ...before, tracked: { t: { version: 2, createdAt: C0, hash: 'x' } }, changes: {} };
    expect(mergeConcurrentNotes(result, before, before).changes).toEqual({});
    // An edit noted during the pass that the pass then uploaded is settled too
    const during = { ...before, changes: { t: { at: T0 + 5, hash: 'y' } } };
    const uploaded = { ...result, tracked: { t: { version: 2, createdAt: C0, hash: 'y' } } };
    expect(mergeConcurrentNotes(uploaded, before, during).changes).toEqual({});
  });

  test('a delete note for a record that never got tracked is dropped', () => {
    const before = noteLocalDeletes(notePendingCreates(emptyCollectionState(), ['n']), ['n'], T0);
    expect(mergeConcurrentNotes(before, before, before).changes).toEqual({});
  });

  test('preserves removal of legacyPending entries confirmed during a pass', () => {
    const before: CollectionSyncState = { ...emptyCollectionState(), legacyPending: ['legacy-1'] };
    const result: CollectionSyncState = { ...before };
    const during: CollectionSyncState = {
      ...emptyCollectionState(),
      pending: ['legacy-1'],
      imported: ['legacy-1'],
    };

    const merged = mergeConcurrentNotes(result, before, during);
    expect(merged.pending).toEqual(['legacy-1']);
    expect(merged.imported).toEqual(['legacy-1']);
    expect(merged.legacyPending).toBeUndefined();
    expect('legacyPending' in merged).toBe(false);

    const mergedEmpty = mergeConcurrentNotes(result, before, { ...during, legacyPending: [] });
    expect(mergedEmpty.legacyPending).toBeUndefined();
    expect('legacyPending' in mergedEmpty).toBe(false);

    const beforeTwo: CollectionSyncState = { ...emptyCollectionState(), legacyPending: ['legacy-1', 'legacy-2'] };
    const duringOne: CollectionSyncState = {
      ...emptyCollectionState(),
      pending: ['legacy-1'],
      imported: ['legacy-1'],
      legacyPending: ['legacy-2'],
    };
    const mergedPartial = mergeConcurrentNotes({ ...beforeTwo }, beforeTwo, duringOne);
    expect(mergedPartial.pending).toEqual(['legacy-1']);
    expect(mergedPartial.legacyPending).toEqual(['legacy-2']);
  });
});

describe('planSync', () => {
  const data = tournamentData('t');
  const edited = { ...data, name: 'edited' };
  const always = () => true;
  const base = { version: 2, createdAt: C0 };

  test('no changes on either side: nothing to do', () => {
    expect(planSync({ local: [{ id: 't', data }], state: tracked({ t: { version: 2, data } }), remote: [summary('t', 2)], shouldUpload: always })).toEqual([]);
  });

  test('local edit or recorded delete with the server unchanged: send it', () => {
    const state = tracked({ t: { version: 2, data } });
    expect(planSync({ local: [{ id: 't', data: edited }], state, remote: [summary('t', 2)], shouldUpload: always })).toEqual([
      { kind: 'push', id: 't', base },
    ]);
    const deleted = noteLocalDeletes(state, ['t'], T0);
    expect(planSync({ local: [], state: deleted, remote: [summary('t', 2)], shouldUpload: always })).toEqual([
      { kind: 'delete-remote', id: 't', base },
    ]);
  });

  test('a synced record missing without a delete is downloaded again, never deleted on the server', () => {
    const state = tracked({ t: { version: 2, data } });
    expect(planSync({ local: [], state, remote: [summary('t', 2)], shouldUpload: always })).toEqual([{ kind: 'pull', id: 't' }]);
    expect(planSync({ local: [], state, remote: [summary('t', 3)], shouldUpload: always })).toEqual([{ kind: 'pull', id: 't' }]);
  });

  test('server moved on and nothing changed here: take the server copy', () => {
    expect(planSync({ local: [{ id: 't', data }], state: tracked({ t: { version: 1, data } }), remote: [summary('t', 3)], shouldUpload: always })).toEqual([
      { kind: 'pull', id: 't' },
    ]);
  });

  test('a re-created row (same version, new createdAt) counts as a server change', () => {
    const state = tracked({ t: { version: 1, data } });
    const recreated = summary('t', 1, T0 + 50, new Date(T0 + 50).toISOString());
    expect(planSync({ local: [{ id: 't', data }], state, remote: [recreated], shouldUpload: always })).toEqual([{ kind: 'pull', id: 't' }]);
    // An older local edit loses to it; a newer one overwrites it, conditional on the new revision
    const older = { ...state, changes: { t: { at: T0 + 10, hash: hashRecord(edited) } } };
    expect(planSync({ local: [{ id: 't', data: edited }], state: older, remote: [recreated], shouldUpload: always })).toEqual([
      { kind: 'pull', id: 't' },
    ]);
    const newer = { ...state, changes: { t: { at: T0 + 90, hash: hashRecord(edited) } } };
    expect(planSync({ local: [{ id: 't', data: edited }], state: newer, remote: [recreated], shouldUpload: always })).toEqual([
      { kind: 'push', id: 't', base: { version: 1, createdAt: recreated.createdAt } },
    ]);
  });

  test('both changed: last write wins by edit time', () => {
    const remote = [summary('t', 2, T0)];
    const at = (time: number, hash: string | null) => ({ changes: { t: { at: time, hash } } });
    const newerEdit = tracked({ t: { version: 1, data } }, at(T0 + 10, hashRecord(edited)));
    const olderEdit = tracked({ t: { version: 1, data } }, at(T0 - 10, hashRecord(edited)));
    expect(planSync({ local: [{ id: 't', data: edited }], state: newerEdit, remote, shouldUpload: always })).toEqual([
      { kind: 'push', id: 't', base },
    ]);
    expect(planSync({ local: [{ id: 't', data: edited }], state: olderEdit, remote, shouldUpload: always })).toEqual([
      { kind: 'pull', id: 't' },
    ]);
    // A newer recorded delete beats an older remote edit, and loses to a newer one
    const newerDelete = tracked({ t: { version: 1, data } }, at(T0 + 10, null));
    const olderDelete = tracked({ t: { version: 1, data } }, at(T0 - 10, null));
    expect(planSync({ local: [], state: newerDelete, remote, shouldUpload: always })).toEqual([{ kind: 'delete-remote', id: 't', base }]);
    expect(planSync({ local: [], state: olderDelete, remote, shouldUpload: always })).toEqual([{ kind: 'pull', id: 't' }]);
  });

  test('deleted on the server: drop an unchanged copy, keep an edited one', () => {
    const state = tracked({ t: { version: 1, data } });
    expect(planSync({ local: [{ id: 't', data }], state, remote: [], shouldUpload: always })).toEqual([{ kind: 'delete-local', id: 't' }]);
    expect(planSync({ local: [{ id: 't', data: edited }], state, remote: [], shouldUpload: always })).toEqual([
      { kind: 'push', id: 't', base: null },
    ]);
    expect(planSync({ local: [], state, remote: [], shouldUpload: always })).toEqual([{ kind: 'forget', id: 't' }]);
  });

  test("another account's copy of a shared id is never sent; this account's copy replaces it unless it is unsynced (Codex PR #7 second review)", () => {
    const state = tracked({ t: { version: 2, data } });
    const theirs = { ...data, name: "another account's copy" };
    const held = (kind: 'synced' | 'unsynced'): ForeignContent => (id, hash) =>
      id === 't' && hash === hashRecord(theirs) ? kind : null;
    const local = [{ id: 't', data: theirs }];
    // Synced in that account: download this account's copy over it, whether or not the server moved
    for (const version of [2, 3]) {
      expect(planSync({ local, state, remote: [summary('t', version)], shouldUpload: always, foreign: held('synced') })).toEqual([
        { kind: 'pull', id: 't' },
      ]);
    }
    // That account's edit, not uploaded yet: leave it alone
    expect(planSync({ local, state, remote: [summary('t', 3)], shouldUpload: always, foreign: held('unsynced') })).toEqual([]);
    // Gone from this account: stop tracking it and keep the copy
    expect(planSync({ local, state, remote: [], shouldUpload: always, foreign: held('synced') })).toEqual([{ kind: 'forget', id: 't' }]);
    // The same content noted as this account's own edit is still sent
    const own = { ...state, changes: { t: { at: T0, hash: hashRecord(theirs) } } };
    expect(planSync({ local, state: own, remote: [summary('t', 2)], shouldUpload: always, foreign: held('synced') })).toEqual([
      { kind: 'push', id: 't', base },
    ]);
    // A record new to this account isn't downloaded over another account's unsynced edit
    const fresh = emptyCollectionState();
    expect(planSync({ local, state: fresh, remote: [summary('t', 1)], shouldUpload: always, foreign: held('unsynced') })).toEqual([]);
    expect(planSync({ local, state: fresh, remote: [summary('t', 1)], shouldUpload: always, foreign: held('synced') })).toEqual([
      { kind: 'pull', id: 't' },
    ]);
  });

  test('untracked records: download new server ones, upload only what shouldUpload allows', () => {
    const state = { ...emptyCollectionState(), localOnly: ['kept'] };
    const local = [
      { id: 'new', data: tournamentData('new') },
      { id: 'guest', data: tournamentData('guest') },
      { id: 'kept', data: tournamentData('kept') },
    ];
    const actions = planSync({
      local,
      state,
      remote: [summary('server', 1), summary('kept', 1)],
      shouldUpload: (id) => id === 'new' || id === 'kept',
    });
    expect(actions).toEqual([
      { kind: 'pull', id: 'server' },
      { kind: 'push', id: 'new', base: null },
    ]);
  });
});

describe('importCandidates', () => {
  test('untracked local records not kept local, not pending, and not synced by another account', () => {
    const state = { ...tracked({ synced: { version: 1, data: {} } }), localOnly: ['kept'], pending: ['created'] };
    const local = ['synced', 'kept', 'created', 'theirs', 'mine'].map((id) => ({ id, data: {} }));
    expect(importCandidates(local, state, new Set(['theirs']))).toEqual(['mine']);
  });
});

describe('sync meta', () => {
  function memoryStorage(entries: Record<string, string>): MetaStorage {
    const keys = Object.keys(entries);
    return {
      getItem: (key) => entries[key] ?? null,
      setItem: (key, value) => {
        entries[key] = value;
      },
      get length() {
        return keys.length;
      },
      key: (index) => keys[index] ?? null,
    };
  }

  test('parses defensively and round-trips', () => {
    expect(parseSyncMeta(null)).toEqual(emptySyncMeta());
    expect(parseSyncMeta('not json')).toEqual(emptySyncMeta());
    expect(parseSyncMeta('{"importChoice":"maybe","collections":{"tournaments":{"tracked":{"a":{"version":"1"}}}}}')).toEqual(
      emptySyncMeta()
    );
    const meta = emptySyncMeta();
    meta.importChoice = 'declined';
    meta.collections.tournaments.tracked.a = { version: 3, createdAt: C0, hash: 'h' };
    meta.collections.tournaments.changes.a = { at: T0, hash: 'x' };
    meta.collections.tournaments.changes.b = { at: T0, hash: null };
    meta.collections.tournaments.pending = ['p'];
    meta.collections['player-lists'].localOnly = ['l'];
    expect(parseSyncMeta(JSON.stringify(meta))).toEqual(meta);
  });

  test("lists ids other accounts on this browser have synced, not this user's", () => {
    const mine = emptySyncMeta();
    mine.collections.tournaments.tracked.m = { version: 1, createdAt: C0, hash: 'h' };
    const theirs = emptySyncMeta();
    theirs.collections.tournaments.tracked.x = { version: 1, createdAt: C0, hash: 'h' };
    theirs.collections['player-lists'].tracked.y = { version: 1, createdAt: C0, hash: 'h' };
    const storage = memoryStorage({
      [syncMetaKey('me')]: JSON.stringify(mine),
      [syncMetaKey('them')]: JSON.stringify(theirs),
      'bracket-maker-tournaments': '[]',
    });
    expect([...idsSyncedByOtherUsers(storage, 'me', 'tournaments')]).toEqual(['x']);
    expect([...idsSyncedByOtherUsers(storage, 'me', 'player-lists')]).toEqual(['y']);
    expect([...idsSyncedByOtherUsers(storage, 'them', 'tournaments')]).toEqual(['m']);
  });

  test("tells content other accounts hold for an id: synced, or an edit they haven't uploaded (Codex PR #7 second review)", () => {
    const mine = emptySyncMeta();
    mine.collections.tournaments.tracked.t = { version: 1, createdAt: C0, hash: 'mine' };
    const theirs = emptySyncMeta();
    theirs.collections.tournaments.tracked.t = { version: 1, createdAt: C0, hash: 'theirs' };
    theirs.collections.tournaments.changes.t = { at: T0, hash: 'their edit' };
    theirs.collections.tournaments.changes.gone = { at: T0, hash: null };
    const storage = memoryStorage({ [syncMetaKey('me')]: JSON.stringify(mine), [syncMetaKey('them')]: JSON.stringify(theirs) });
    const held = contentHeldByOtherUsers(storage, 'me', 'tournaments');
    expect(held('t', 'theirs')).toBe('synced');
    expect(held('t', 'their edit')).toBe('unsynced');
    expect(held('t', 'mine')).toBeNull();
    expect(held('t', 'anything else')).toBeNull();
    expect(held('other', 'theirs')).toBeNull();
    expect(contentHeldByOtherUsers(storage, 'me', 'player-lists')('t', 'theirs')).toBeNull();
    expect(contentHeldByOtherUsers(storage, 'them', 'tournaments')('t', 'mine')).toBe('synced');
  });

  test('includes pending records awaiting first upload in foreign ownership checks', () => {
    const alice = emptySyncMeta();
    alice.collections.tournaments.pending = ['p1'];
    alice.collections['player-lists'].changes.c1 = { at: T0, hash: 'h1' };
    const storage = memoryStorage({ [syncMetaKey('alice')]: JSON.stringify(alice) });

    expect([...idsOwnedByOtherUsers(storage, 'bob', 'tournaments')]).toEqual(['p1']);
    expect([...idsSyncedByOtherUsers(storage, 'bob', 'tournaments')]).toEqual(['p1']);
    expect([...idsOwnedByOtherUsers(storage, 'bob', 'player-lists')]).toEqual(['c1']);
    expect([...idsOwnedByOtherUsers(storage, 'alice', 'tournaments')]).toEqual([]);

    const held = contentHeldByOtherUsers(storage, 'bob', 'tournaments');
    expect(held('p1', 'any-hash')).toBe('unsynced');
    expect(held('other', 'any-hash')).toBeNull();

    bindPendingRecord(storage, 'bob', 'tournaments', 'b1');
    expect(loadSyncMeta(storage, 'bob').collections.tournaments.pending).toEqual(['b1']);
    expect([...hiddenGuestIdsForUser(storage, 'bob', 'tournaments')].sort()).toEqual(['b1', 'p1']);
  });

  test('noteLocalChanges and planSync ignore unnoted tracked mismatches when requireNotedChanges is set', () => {
    const original = tournamentData('t1', 'original');
    const changed = { ...original, name: 'unnoted change' };
    const state = tracked({ t1: { version: 1, data: original } });

    const next = noteLocalChanges(state, [{ id: 't1', data: changed }], T0 + 1000, undefined, {
      preserveExistingOnly: true,
    });
    expect(next.changes).toEqual({});

    expect(
      planSync({
        local: [{ id: 't1', data: changed }],
        state,
        remote: [summary('t1', 1)],
        shouldUpload: () => true,
        requireNotedChanges: true,
      })
    ).toEqual([{ kind: 'pull', id: 't1' }]);

    expect(
      planSync({
        local: [{ id: 't1', data: changed }],
        state,
        remote: [],
        shouldUpload: () => true,
        requireNotedChanges: true,
      })
    ).toEqual([{ kind: 'forget', id: 't1' }]);

    const noted = { ...state, changes: { t1: { at: T0 + 500, hash: hashRecord(changed) } } };
    expect(
      planSync({
        local: [{ id: 't1', data: changed }],
        state: noted,
        remote: [summary('t1', 1)],
        shouldUpload: () => true,
        requireNotedChanges: true,
      })
    ).toEqual([{ kind: 'push', id: 't1', base: { version: 1, createdAt: C0 } }]);
  });

  test('legacy account migration copies only hash-matched records and defers unhashed pending records for confirmation', () => {
    const unmodified = tournamentData('t1', 'Synced copy');
    const offlineEdit = tournamentData('t2', 'Owner offline edit');
    const guestModified = tournamentData('t3', 'Guest modified copy');
    const pendingMatched = tournamentData('t4', 'Pending with matching hash');
    const pendingGuestEdited = tournamentData('t5', 'Pending edited as guest');
    const pendingNoHash = tournamentData('t6', 'Pending without hash');
    const trackedOriginal = tournamentData('t3', 'Cloud copy');

    const listUnmodified = playerListData('l1', 'Synced list');
    const listPendingMatched = playerListData('l2', 'Pending list with hash');
    const listPendingGuestEdited = playerListData('l3', 'Pending list edited as guest');
    const listPendingNoHash = playerListData('l4', 'Pending list without hash');
    const listGuestModified = playerListData('l5', 'Guest modified list');
    const listTrackedOriginal = playerListData('l5', 'Cloud list');

    const alice = emptySyncMeta();
    alice.collections.tournaments.tracked.t1 = { version: 1, createdAt: C0, hash: hashRecord(unmodified) };
    alice.collections.tournaments.tracked.t2 = { version: 1, createdAt: C0, hash: hashRecord(tournamentData('t2', 'Old')) };
    alice.collections.tournaments.changes.t2 = { at: T0, hash: hashRecord(offlineEdit) };
    alice.collections.tournaments.tracked.t3 = { version: 1, createdAt: C0, hash: hashRecord(trackedOriginal) };
    alice.collections.tournaments.pending = ['t4', 't5', 't6'];
    alice.collections.tournaments.changes.t4 = { at: T0, hash: hashRecord(pendingMatched) };
    alice.collections.tournaments.changes.t5 = { at: T0, hash: hashRecord(tournamentData('t5', 'Signed-in pending copy')) };

    alice.collections['player-lists'].tracked.l1 = { version: 1, createdAt: C0, hash: hashRecord(listUnmodified) };
    alice.collections['player-lists'].tracked.l5 = { version: 1, createdAt: C0, hash: hashRecord(listTrackedOriginal) };
    alice.collections['player-lists'].pending = ['l2', 'l3', 'l4'];
    alice.collections['player-lists'].changes.l2 = { at: T0, hash: hashRecord(listPendingMatched) };
    alice.collections['player-lists'].changes.l3 = { at: T0, hash: hashRecord(playerListData('l3', 'Signed-in pending list')) };

    const entries: Record<string, string> = {
      [syncMetaKey('alice')]: JSON.stringify(alice),
      [storageKeyFor('tournaments', null)]: JSON.stringify([
        unmodified,
        offlineEdit,
        guestModified,
        pendingMatched,
        pendingGuestEdited,
        pendingNoHash,
      ]),
      [storageKeyFor('player-lists', null)]: JSON.stringify([
        listUnmodified,
        listPendingMatched,
        listPendingGuestEdited,
        listPendingNoHash,
        listGuestModified,
      ]),
    };
    const storage: MetaStorage = {
      getItem: (key) => entries[key] ?? null,
      setItem: (key, value) => {
        entries[key] = value;
      },
      get length() {
        return Object.keys(entries).length;
      },
      key: (index) => Object.keys(entries)[index] ?? null,
    };

    expect(storageKeyFor('tournaments', null)).toBe('bracket-maker-tournaments');
    expect(storageKeyFor('tournaments', 'alice')).toBe('bracket-maker-tournaments:alice');
    expect(storageKeyFor('player-lists', null)).toBe('bracket-maker-player-lists');
    expect(storageKeyFor('player-lists', 'alice')).toBe('bracket-maker-player-lists:alice');

    const result = migrateLegacyAccountStorage(storage, 'alice', () => T0 + 500);
    expect(result).toEqual({ tournaments: true, playerLists: true });
    // Unhashed legacy pending records (t6, l4) are NOT copied silently into account storage
    const migratedTournaments = JSON.parse(entries[storageKeyFor('tournaments', 'alice')] ?? '[]') as { id: string }[];
    expect(migratedTournaments.map((item) => item.id).sort()).toEqual(['t1', 't2', 't4']);
    const migratedLists = JSON.parse(entries[storageKeyFor('player-lists', 'alice')] ?? '[]') as { id: string }[];
    expect(migratedLists.map((item) => item.id).sort()).toEqual(['l1', 'l2']);

    // They stay in guest storage and are flagged in legacyPending for owner confirmation
    const remainingGuestTournaments = JSON.parse(entries[storageKeyFor('tournaments', null)] ?? '[]') as { id: string }[];
    expect(remainingGuestTournaments.map((item) => item.id)).toContain('t6');
    const remainingGuestLists = JSON.parse(entries[storageKeyFor('player-lists', null)] ?? '[]') as { id: string }[];
    expect(remainingGuestLists.map((item) => item.id)).toContain('l4');

    const updatedMeta = loadSyncMeta(storage, 'alice');
    expect(updatedMeta.collections.tournaments.pending).not.toContain('t6');
    expect(updatedMeta.collections.tournaments.legacyPending).toEqual(['t6']);
    expect(updatedMeta.collections.tournaments.changes.t6).toBeUndefined();
    expect(updatedMeta.collections['player-lists'].pending).not.toContain('l4');
    expect(updatedMeta.collections['player-lists'].legacyPending).toEqual(['l4']);
    expect(updatedMeta.collections['player-lists'].changes.l4).toBeUndefined();
  });

  test('legacy account migration leaves unhashed pending records in guest storage and does not auto-upload them', async () => {
    const legacyTournament = tournamentData('p-t1', 'Offline Pending Tournament');
    const legacyList = playerListData('p-l1', 'Offline Pending List');

    const bob = emptySyncMeta();
    bob.collections.tournaments.pending = ['p-t1'];
    bob.collections.tournaments.changes['p-t1'] = { at: T0 - 500, hash: '' };
    bob.collections['player-lists'].pending = ['p-l1'];

    const entries: Record<string, string> = {
      [syncMetaKey('bob')]: JSON.stringify(bob),
      [storageKeyFor('tournaments', null)]: JSON.stringify([legacyTournament]),
      [storageKeyFor('player-lists', null)]: JSON.stringify([legacyList]),
    };
    const storage: MetaStorage = {
      getItem: (key) => entries[key] ?? null,
      setItem: (key, value) => {
        entries[key] = value;
      },
      get length() {
        return Object.keys(entries).length;
      },
      key: (index) => Object.keys(entries)[index] ?? null,
    };

    expect(migrateLegacyAccountStorage(storage, 'bob', () => T0)).toEqual({ tournaments: false, playerLists: false });

    // Nothing was copied into bob's dedicated account working copies
    expect(storage.getItem(storageKeyFor('tournaments', 'bob'))).toBeNull();
    expect(storage.getItem(storageKeyFor('player-lists', 'bob'))).toBeNull();
    // Source records remain in guest storage untouched
    expect(JSON.parse(entries[storageKeyFor('tournaments', null)] ?? '[]')).toEqual([legacyTournament]);
    expect(JSON.parse(entries[storageKeyFor('player-lists', null)] ?? '[]')).toEqual([legacyList]);

    const afterMigration = loadSyncMeta(storage, 'bob');
    expect(afterMigration.collections.tournaments.pending).toEqual([]);
    expect(afterMigration.collections.tournaments.legacyPending).toEqual(['p-t1']);
    expect(afterMigration.collections.tournaments.changes['p-t1']).toBeUndefined();
    expect(afterMigration.collections['player-lists'].pending).toEqual([]);
    expect(afterMigration.collections['player-lists'].legacyPending).toEqual(['p-l1']);

    // Other accounts treat bob's unconfirmed legacy pending IDs as foreign
    expect(hiddenGuestIdsForUser(storage, 'alice', 'tournaments').has('p-t1')).toBe(true);
    expect(hiddenGuestIdsForUser(storage, 'alice', 'player-lists').has('p-l1')).toBe(true);
    // Bob himself can still see them locally until confirmed or declined
    expect(hiddenGuestIdsForUser(storage, 'bob', 'tournaments').has('p-t1')).toBe(false);
    expect(hiddenGuestIdsForUser(storage, 'bob', 'player-lists').has('p-l1')).toBe(false);

    // Re-running migration is idempotent
    expect(migrateLegacyAccountStorage(storage, 'bob', () => T0 + 100)).toEqual({ tournaments: false, playerLists: false });

    // A sync pass against bob's empty account working copy uploads nothing without confirmation
    const store = createMemorySyncStore(() => new Date(T0 + 2000));
    const onlineApi = inProcessApi({ getUserId: async () => 'bob', getStore: () => store }, 'bob');
    const emptyLocal = (): LocalCollection => ({
      read: () => [],
      apply: () => ({ rejected: [], saved: true }),
    });

    const tournamentPass = await syncCollection({
      collection: 'tournaments',
      api: onlineApi,
      local: emptyLocal(),
      state: afterMigration.collections.tournaments,
      requireNotedChanges: true,
      now: () => T0 + 2000,
      shouldUpload: (id) => afterMigration.collections.tournaments.pending.includes(id),
    });
    expect(tournamentPass.outcome).toBe('synced');
    expect(await store.get('tournaments', 'bob', 'p-t1')).toBeNull();

    const listPass = await syncCollection({
      collection: 'player-lists',
      api: onlineApi,
      local: emptyLocal(),
      state: afterMigration.collections['player-lists'],
      requireNotedChanges: true,
      now: () => T0 + 2000,
      shouldUpload: (id) => afterMigration.collections['player-lists'].pending.includes(id),
    });
    expect(listPass.outcome).toBe('synced');
    expect(await store.get('player-lists', 'bob', 'p-l1')).toBeNull();
  });

  test('legacy account migration does not append unhashed pending records when the account key already exists', () => {
    const existingTournament = tournamentData('t-existing', 'Existing Account Cup');
    const missingPendingTournament = tournamentData('t-pending', 'Legacy Pending Cup');
    const guestOnlyTournament = tournamentData('t-guest', 'Guest Cup');

    const existingList = playerListData('l-existing', 'Existing Account List');
    const missingPendingList = playerListData('l-pending', 'Legacy Pending List');
    const guestOnlyList = playerListData('l-guest', 'Guest List');

    const alice = emptySyncMeta();
    alice.collections.tournaments.pending = ['t-pending'];
    alice.collections['player-lists'].pending = ['l-pending'];

    const entries: Record<string, string> = {
      [syncMetaKey('alice')]: JSON.stringify(alice),
      [storageKeyFor('tournaments', 'alice')]: JSON.stringify([existingTournament]),
      [storageKeyFor('player-lists', 'alice')]: JSON.stringify([existingList]),
      [storageKeyFor('tournaments', null)]: JSON.stringify([existingTournament, missingPendingTournament, guestOnlyTournament]),
      [storageKeyFor('player-lists', null)]: JSON.stringify([existingList, missingPendingList, guestOnlyList]),
    };
    const storage: MetaStorage = {
      getItem: (key) => entries[key] ?? null,
      setItem: (key, value) => {
        entries[key] = value;
      },
      get length() {
        return Object.keys(entries).length;
      },
      key: (index) => Object.keys(entries)[index] ?? null,
    };

    expect(migrateLegacyAccountStorage(storage, 'alice', () => T0)).toEqual({ tournaments: false, playerLists: false });
    const migratedTournaments = JSON.parse(entries[storageKeyFor('tournaments', 'alice')] ?? '[]') as { id: string }[];
    const migratedLists = JSON.parse(entries[storageKeyFor('player-lists', 'alice')] ?? '[]') as { id: string }[];
    expect(migratedTournaments.map((item) => item.id)).toEqual(['t-existing']);
    expect(migratedLists.map((item) => item.id)).toEqual(['l-existing']);

    const meta = loadSyncMeta(storage, 'alice');
    expect(meta.collections.tournaments.pending).toEqual([]);
    expect(meta.collections.tournaments.legacyPending).toEqual(['t-pending']);
    expect(meta.collections['player-lists'].pending).toEqual([]);
    expect(meta.collections['player-lists'].legacyPending).toEqual(['l-pending']);
    expect(migrateLegacyAccountStorage(storage, 'alice', () => T0 + 100)).toEqual({ tournaments: false, playerLists: false });
  });

  test('legacy account migration still skips pending or tracked IDs whose shared-key content mismatches recorded hashes', () => {
    const trackedGuestEditedTournament = tournamentData('tr-t1', 'Tracked edited while signed out');
    const pendingGuestEditedTournament = tournamentData('pn-t1', 'Pending edited while signed out');
    const trackedGuestEditedList = playerListData('tr-l1', 'Tracked list edited while signed out');
    const pendingGuestEditedList = playerListData('pn-l1', 'Pending list edited while signed out');

    const bob = emptySyncMeta();
    bob.collections.tournaments.tracked['tr-t1'] = {
      version: 1,
      createdAt: C0,
      hash: hashRecord(tournamentData('tr-t1', 'Original tracked tournament')),
    };
    bob.collections.tournaments.pending = ['pn-t1'];
    bob.collections.tournaments.changes['pn-t1'] = {
      at: T0,
      hash: hashRecord(tournamentData('pn-t1', 'Original pending tournament')),
    };
    bob.collections['player-lists'].tracked['tr-l1'] = {
      version: 1,
      createdAt: C0,
      hash: hashRecord(playerListData('tr-l1', 'Original tracked list')),
    };
    bob.collections['player-lists'].pending = ['pn-l1'];
    bob.collections['player-lists'].changes['pn-l1'] = {
      at: T0,
      hash: hashRecord(playerListData('pn-l1', 'Original pending list')),
    };

    const entries: Record<string, string> = {
      [syncMetaKey('bob')]: JSON.stringify(bob),
      [storageKeyFor('tournaments', null)]: JSON.stringify([trackedGuestEditedTournament, pendingGuestEditedTournament]),
      [storageKeyFor('player-lists', null)]: JSON.stringify([trackedGuestEditedList, pendingGuestEditedList]),
    };
    const storage: MetaStorage = {
      getItem: (key) => entries[key] ?? null,
      setItem: (key, value) => {
        entries[key] = value;
      },
      get length() {
        return Object.keys(entries).length;
      },
      key: (index) => Object.keys(entries)[index] ?? null,
    };

    expect(migrateLegacyAccountStorage(storage, 'bob', () => T0)).toEqual({ tournaments: false, playerLists: false });
    expect(storage.getItem(storageKeyFor('tournaments', 'bob'))).toBeNull();
    expect(storage.getItem(storageKeyFor('player-lists', 'bob'))).toBeNull();
  });

  test('legacy account migration skips unhashed pending IDs also owned by another account', () => {
    const contestedTournament = tournamentData('shared-t1', 'Contested tournament');
    const contestedList = playerListData('shared-l1', 'Contested list');

    const alice = emptySyncMeta();
    alice.collections.tournaments.pending = ['shared-t1'];
    alice.collections['player-lists'].pending = ['shared-l1'];

    const bob = emptySyncMeta();
    bob.collections.tournaments.tracked['shared-t1'] = { version: 1, createdAt: C0, hash: hashRecord(contestedTournament) };
    bob.collections['player-lists'].tracked['shared-l1'] = { version: 1, createdAt: C0, hash: hashRecord(contestedList) };

    const entries: Record<string, string> = {
      [syncMetaKey('alice')]: JSON.stringify(alice),
      [syncMetaKey('bob')]: JSON.stringify(bob),
      [storageKeyFor('tournaments', null)]: JSON.stringify([contestedTournament]),
      [storageKeyFor('player-lists', null)]: JSON.stringify([contestedList]),
    };
    const storage: MetaStorage = {
      getItem: (key) => entries[key] ?? null,
      setItem: (key, value) => {
        entries[key] = value;
      },
      get length() {
        return Object.keys(entries).length;
      },
      key: (index) => Object.keys(entries)[index] ?? null,
    };

    expect(migrateLegacyAccountStorage(storage, 'alice', () => T0)).toEqual({ tournaments: false, playerLists: false });
    expect(storage.getItem(storageKeyFor('tournaments', 'alice'))).toBeNull();
    expect(storage.getItem(storageKeyFor('player-lists', 'alice'))).toBeNull();
  });

  test('legacy account migration removes exact migrated guest sources while preserving distinct guest-edited versions and unreadable entries', () => {
    const synced = tournamentData('t1', 'Synced Cup');
    const legacyPending = tournamentData('t2', 'Legacy Pending Cup');
    const guestEdited = tournamentData('t3', 'Distinct Guest Edit');
    const guestOnly = tournamentData('g1', 'Guest Only Cup');
    const unreadable = { id: 'future-1', name: 'Future format', format: 'ladder', status: 'active' };

    const syncedList = playerListData('l1', 'Synced Roster');
    const guestEditedList = playerListData('l2', 'Distinct Guest Roster');
    const guestOnlyList = playerListData('gl1', 'Guest Only Roster');

    const alice = emptySyncMeta();
    alice.collections.tournaments.tracked.t1 = { version: 1, createdAt: C0, hash: hashRecord(synced) };
    alice.collections.tournaments.pending = ['t2'];
    alice.collections.tournaments.tracked.t3 = {
      version: 1,
      createdAt: C0,
      hash: hashRecord(tournamentData('t3', 'Original Cloud Copy')),
    };
    alice.collections['player-lists'].tracked.l1 = { version: 1, createdAt: C0, hash: hashRecord(syncedList) };
    alice.collections['player-lists'].tracked.l2 = {
      version: 1,
      createdAt: C0,
      hash: hashRecord(playerListData('l2', 'Original Cloud Roster')),
    };

    const entries: Record<string, string> = {
      [syncMetaKey('alice')]: JSON.stringify(alice),
      [storageKeyFor('tournaments', null)]: JSON.stringify([synced, legacyPending, guestEdited, guestOnly, unreadable]),
      [storageKeyFor('player-lists', null)]: JSON.stringify([syncedList, guestEditedList, guestOnlyList]),
    };
    const storage: MetaStorage = {
      getItem: (key) => entries[key] ?? null,
      setItem: (key, value) => {
        entries[key] = value;
      },
      get length() {
        return Object.keys(entries).length;
      },
      key: (index) => Object.keys(entries)[index] ?? null,
    };

    expect(migrateLegacyAccountStorage(storage, 'alice', () => T0)).toEqual({ tournaments: true, playerLists: true });

    const accountTournaments = JSON.parse(entries[storageKeyFor('tournaments', 'alice')] ?? '[]') as { id: string }[];
    const guestTournaments = JSON.parse(entries[storageKeyFor('tournaments', null)] ?? '[]') as { id: string; name?: string }[];
    expect(accountTournaments.map((item) => item.id)).toEqual(['t1']);
    expect(guestTournaments).toEqual([legacyPending, guestEdited, guestOnly, unreadable]);

    const accountLists = JSON.parse(entries[storageKeyFor('player-lists', 'alice')] ?? '[]') as { id: string }[];
    const guestLists = JSON.parse(entries[storageKeyFor('player-lists', null)] ?? '[]') as { id: string }[];
    expect(accountLists.map((item) => item.id)).toEqual(['l1']);
    expect(guestLists).toEqual([guestEditedList, guestOnlyList]);
  });

  test('legacy account migration leaves guest storage untouched if the account write fails and records fallback markers if guest cleanup fails', () => {
    const synced = tournamentData('t1', 'Synced Cup');
    const guestOnly = tournamentData('g1', 'Guest Only');

    const alice = emptySyncMeta();
    alice.collections.tournaments.tracked.t1 = { version: 1, createdAt: C0, hash: hashRecord(synced) };

    // Case 1: account write fails -> guest storage stays intact
    const failAccountEntries: Record<string, string> = {
      [syncMetaKey('alice')]: JSON.stringify(alice),
      [storageKeyFor('tournaments', null)]: JSON.stringify([synced, guestOnly]),
    };
    const failAccountStorage: MetaStorage = {
      getItem: (key) => failAccountEntries[key] ?? null,
      setItem: (key, value) => {
        if (key === storageKeyFor('tournaments', 'alice')) throw new Error('quota');
        failAccountEntries[key] = value;
      },
      get length() {
        return Object.keys(failAccountEntries).length;
      },
      key: (index) => Object.keys(failAccountEntries)[index] ?? null,
    };
    expect(migrateLegacyAccountStorage(failAccountStorage, 'alice', () => T0)).toEqual({
      tournaments: false,
      playerLists: false,
    });
    expect(JSON.parse(failAccountEntries[storageKeyFor('tournaments', null)] ?? '[]')).toEqual([synced, guestOnly]);

    // Case 2: account write succeeds, guest cleanup fails -> fallback marker keeps migrated ID hidden even after tracked is cleared
    const failGuestEntries: Record<string, string> = {
      [syncMetaKey('alice')]: JSON.stringify(alice),
      [storageKeyFor('tournaments', null)]: JSON.stringify([synced, guestOnly]),
    };
    const failGuestStorage: MetaStorage = {
      getItem: (key) => failGuestEntries[key] ?? null,
      setItem: (key, value) => {
        if (key === storageKeyFor('tournaments', null)) throw new Error('quota');
        failGuestEntries[key] = value;
      },
      get length() {
        return Object.keys(failGuestEntries).length;
      },
      key: (index) => Object.keys(failGuestEntries)[index] ?? null,
    };
    expect(migrateLegacyAccountStorage(failGuestStorage, 'alice', () => T0)).toEqual({
      tournaments: true,
      playerLists: false,
    });
    const migratedMeta = loadSyncMeta(failGuestStorage, 'alice');
    expect(migratedMeta.collections.tournaments.imported).toContain('t1');
    // Simulate deleting the account copy and clearing tracked
    delete migratedMeta.collections.tournaments.tracked.t1;
    failGuestEntries[syncMetaKey('alice')] = JSON.stringify(migratedMeta);
    expect(hiddenGuestIdsForUser(failGuestStorage, 'alice', 'tournaments').has('t1')).toBe(true);
  });
});

/**
 * A browser: tournaments in memory (validated like localStorage reads), its sync state,
 * and the real client talking to the real handlers in-process. `server` decides who
 * the server thinks is signed in (defaults to the device's own user).
 */
function device(user: string, store: ReturnType<typeof createMemorySyncStore>, clock: { now: number }) {
  const items = new Map<string, unknown>();
  let storageFull = false;
  const local: LocalCollection & { items: Map<string, unknown> } = {
    items,
    read: () => [...items].map(([id, data]) => ({ id, data })),
    apply({ upsert, remove }) {
      // Like localStorage over its quota: the write throws and nothing changes
      if (storageFull) return { rejected: [], saved: false };
      const { tournaments, rejected } = tournamentsFromRecords(upsert);
      for (const t of tournaments) items.set(t.id, serializeTournament(t));
      for (const id of remove) items.delete(id);
      return { rejected, saved: true };
    },
  };
  let online = true;
  let sessionUser: string | null = user;
  let state = emptyCollectionState();
  const api: SyncApi = inProcessApi(
    { getUserId: async () => sessionUser, getStore: () => store },
    user,
    { online: () => online }
  );
  return {
    local,
    api,
    get state() {
      return state;
    },
    setOnline(value: boolean) {
      online = value;
    },
    /** This browser's storage is full: writes of downloaded data fail */
    setStorageFull(value: boolean) {
      storageFull = value;
    },
    /** Another account signs in on this browser (the server session changes) */
    switchSession(next: string | null) {
      sessionUser = next;
    },
    /** A user edit (or delete), noted the way the provider does on a local change */
    write(id: string, data: unknown | undefined) {
      if (data === undefined) {
        items.delete(id);
        state = noteLocalChanges(noteLocalDeletes(state, [id], clock.now), local.read(), clock.now);
      } else {
        items.set(id, data);
        state = noteLocalChanges(state, local.read(), clock.now);
      }
    },
    name(id: string) {
      return (items.get(id) as { name?: string } | undefined)?.name;
    },
    async sync(options: { shouldUpload?: (id: string) => boolean; api?: SyncApi; isActive?: () => boolean } = {}) {
      const result = await syncCollection({
        collection: 'tournaments',
        api: options.api ?? api,
        local,
        state,
        now: () => clock.now,
        shouldUpload: options.shouldUpload ?? (() => true),
        isActive: options.isActive,
      });
      state = result.state;
      return result.outcome;
    },
  };
}

function setup() {
  const clock = { now: T0 };
  const store = createMemorySyncStore(() => new Date(clock.now));
  return { clock, store, laptop: device('alice', store, clock), phone: device('alice', store, clock) };
}

/** Wrap an API so `hook` runs once, right before the first call of `method` returns; it gets the call's arguments */
function interceptOnce(api: SyncApi, method: keyof SyncApi, hook: (...args: unknown[]) => Promise<void> | void): SyncApi {
  let done = false;
  const wrapped = { ...api };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (wrapped as any)[method] = async (...args: unknown[]) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await (api as any)[method](...args);
    if (!done) {
      done = true;
      await hook(...args);
    }
    return result;
  };
  return wrapped;
}

describe('two devices through the sync API', () => {
  test('a tournament created on one device appears on the other, and edits flow both ways', async () => {
    const { clock, store, laptop, phone } = setup();
    laptop.write('t1', tournamentData('t1', 'Friday cup'));
    expect(await laptop.sync()).toBe('synced');
    expect(laptop.state.tracked.t1.version).toBe(1);

    clock.now += 1000;
    expect(await phone.sync()).toBe('synced');
    expect(phone.name('t1')).toBe('Friday cup');

    clock.now += 1000;
    phone.write('t1', tournamentData('t1', 'Friday finals'));
    await phone.sync();
    clock.now += 1000;
    await laptop.sync();
    expect(laptop.name('t1')).toBe('Friday finals');
    expect((await store.get('tournaments', 'alice', 't1'))?.version).toBe(2);
    // Steady state: another pass changes nothing
    await laptop.sync();
    await phone.sync();
    expect((await store.get('tournaments', 'alice', 't1'))?.version).toBe(2);
  });

  test('concurrent edits: the later edit wins even when it syncs second', async () => {
    const { clock, laptop, phone } = setup();
    laptop.write('t1', tournamentData('t1', 'original'));
    await laptop.sync();
    await phone.sync();

    clock.now += 1000;
    laptop.write('t1', tournamentData('t1', 'laptop edit (older)'));
    clock.now += 1000;
    phone.write('t1', tournamentData('t1', 'phone edit (newer)'));
    clock.now += 1000;
    await laptop.sync();
    clock.now += 1000;
    await phone.sync();
    await laptop.sync();
    expect(phone.name('t1')).toBe('phone edit (newer)');
    expect(laptop.name('t1')).toBe('phone edit (newer)');
  });

  test('concurrent edits: an older edit that syncs second takes the server copy', async () => {
    const { clock, laptop, phone } = setup();
    laptop.write('t1', tournamentData('t1', 'original'));
    await laptop.sync();
    await phone.sync();

    clock.now += 1000;
    phone.write('t1', tournamentData('t1', 'phone edit (older)'));
    clock.now += 1000;
    laptop.write('t1', tournamentData('t1', 'laptop edit (newer)'));
    await laptop.sync();
    clock.now += 1000;
    await phone.sync();
    expect(phone.name('t1')).toBe('laptop edit (newer)');
    expect(phone.state.changes).toEqual({});
  });

  test('the latest of several offline edits is what competes (Codex BM-8 review)', async () => {
    const { clock, laptop, phone } = setup();
    laptop.write('t1', tournamentData('t1', 'original'));
    await laptop.sync();
    await phone.sync();

    phone.setOnline(false);
    clock.now += 1000;
    phone.write('t1', tournamentData('t1', 'phone edit 1'));
    clock.now += 1000;
    laptop.write('t1', tournamentData('t1', 'laptop edit'));
    await laptop.sync();
    clock.now += 1000;
    phone.write('t1', tournamentData('t1', 'phone edit 2 (latest)'));
    phone.setOnline(true);
    await phone.sync();
    await laptop.sync();
    expect(laptop.name('t1')).toBe('phone edit 2 (latest)');
  });

  test('a stale write gets 409 and is settled by last write wins', async () => {
    const { clock, store, laptop, phone } = setup();
    laptop.write('t1', tournamentData('t1', 'original'));
    await laptop.sync();
    await phone.sync();

    // The phone's list says version 1, but the server moves to 2 before its upload lands
    clock.now += 1000;
    phone.write('t1', tournamentData('t1', 'phone (newer)'));
    const row = await store.get('tournaments', 'alice', 't1');
    const racing = interceptOnce(phone.api, 'list', async () => {
      await store.update('tournaments', 'alice', { id: 't1', name: 'server', data: tournamentData('t1', 'server (older)'), editedAt: new Date(T0 + 500) }, row!);
    });
    expect(await phone.sync({ api: racing })).toBe('synced');
    const after = await store.get('tournaments', 'alice', 't1');
    expect((after?.data as { name: string }).name).toBe('phone (newer)');
    expect(after?.version).toBe(3);
  });

  test('an edit made while a download is in flight is not overwritten (Codex BM-8 review)', async () => {
    const { clock, laptop, phone } = setup();
    laptop.write('t1', tournamentData('t1', 'original'));
    await laptop.sync();
    await phone.sync();

    clock.now += 1000;
    laptop.write('t1', tournamentData('t1', 'laptop edit'));
    await laptop.sync();

    // The phone starts downloading the laptop's edit; the user scores a match meanwhile
    clock.now += 1000;
    const racing = interceptOnce(phone.api, 'get', () => {
      phone.write('t1', tournamentData('t1', 'score entered during download'));
    });
    await phone.sync({ api: racing });
    expect(phone.name('t1')).toBe('score entered during download');
    // The follow-up pass (the edit's change event) uploads it: it is the latest edit
    clock.now += 1000;
    await phone.sync();
    await laptop.sync();
    expect(laptop.name('t1')).toBe('score entered during download');
  });

  test('an edit made while the list is in flight is not lost to an older server copy (Codex PR #7 review)', async () => {
    const { clock, laptop, phone } = setup();
    laptop.write('t1', tournamentData('t1', 'original'));
    await laptop.sync();
    await phone.sync();

    clock.now += 1000;
    laptop.write('t1', tournamentData('t1', 'laptop edit (older)'));
    await laptop.sync();

    // The phone lists (seeing the laptop's edit); the user edits t1 before the list returns
    clock.now += 1000;
    const racing = interceptOnce(phone.api, 'list', () => {
      phone.write('t1', tournamentData('t1', 'phone edit during the list (newer)'));
    });
    await phone.sync({ api: racing });
    expect(phone.name('t1')).toBe('phone edit during the list (newer)');
    await laptop.sync();
    expect(laptop.name('t1')).toBe('phone edit during the list (newer)');
  });

  test('an edit made while an earlier download is in flight is not overwritten by its own download (Codex PR #7 second review)', async () => {
    const { clock, laptop, phone } = setup();
    laptop.write('t1', tournamentData('t1', 'original'));
    laptop.write('t2', tournamentData('t2', 'original'));
    await laptop.sync();
    await phone.sync();

    clock.now += 1000;
    laptop.write('t1', tournamentData('t1', 'laptop edit'));
    laptop.write('t2', tournamentData('t2', 'laptop edit (older)'));
    await laptop.sync();

    // The phone plans both downloads; while the first is in flight the user edits the other record
    clock.now += 1000;
    let edited = '';
    const racing = interceptOnce(phone.api, 'get', (_collection, id) => {
      edited = id === 't1' ? 't2' : 't1';
      phone.write(edited, tournamentData(edited, 'phone edit during a download (newer)'));
    });
    expect(await phone.sync({ api: racing })).toBe('synced');
    expect(phone.name(edited)).toBe('phone edit during a download (newer)');
    clock.now += 1000;
    await phone.sync();
    await laptop.sync();
    expect(laptop.name(edited)).toBe('phone edit during a download (newer)');
  });

  test('a download this browser cannot store (storage full) keeps its old revision and is retried (Codex PR #7 third review)', async () => {
    const { clock, laptop, phone } = setup();
    laptop.write('t1', tournamentData('t1', 'original'));
    await laptop.sync();
    await phone.sync();

    clock.now += 1000;
    laptop.write('t1', tournamentData('t1', 'laptop edit'));
    await laptop.sync();

    // The phone can't save the download: the pass reports it and the revision stays the one it has
    clock.now += 1000;
    phone.setStorageFull(true);
    expect(await phone.sync()).toBe('error');
    expect(phone.name('t1')).toBe('original');
    expect(phone.state.tracked.t1.version).toBe(1);

    // Once there is room, the next pass downloads it
    phone.setStorageFull(false);
    expect(await phone.sync()).toBe('synced');
    expect(phone.name('t1')).toBe('laptop edit');
    expect(phone.state.tracked.t1.version).toBe(2);
  });

  test('a delete from another device this browser cannot store is retried, never uploaded again (Codex PR #7 third review)', async () => {
    const { clock, store, laptop, phone } = setup();
    laptop.write('t1', tournamentData('t1'));
    await laptop.sync();
    await phone.sync();

    clock.now += 1000;
    laptop.write('t1', undefined);
    await laptop.sync();
    expect(await store.get('tournaments', 'alice', 't1')).toBeNull();

    clock.now += 1000;
    phone.setStorageFull(true);
    expect(await phone.sync()).toBe('error');
    expect(phone.state.tracked.t1).toBeDefined();
    phone.setStorageFull(false);
    expect(await phone.sync()).toBe('synced');
    expect(phone.name('t1')).toBeUndefined();
    expect(await phone.sync()).toBe('synced');
    expect(await store.get('tournaments', 'alice', 't1')).toBeNull();
  });

  test('recorded deletes propagate; a record that only went missing comes back (Codex BM-8 review)', async () => {
    const { clock, store, laptop, phone } = setup();
    laptop.write('t1', tournamentData('t1'));
    laptop.write('t2', tournamentData('t2'));
    await laptop.sync();
    await phone.sync();

    // Another tab wrote an older list over t2: missing, but nobody deleted it
    phone.local.items.delete('t2');
    await phone.sync();
    expect(phone.name('t2')).toBe('Tournament t2');
    expect(await store.get('tournaments', 'alice', 't2')).not.toBeNull();

    // A real delete
    clock.now += 1000;
    laptop.write('t1', undefined);
    await laptop.sync();
    expect(await store.get('tournaments', 'alice', 't1')).toBeNull();
    await phone.sync();
    expect(phone.local.items.has('t1')).toBe(false);
  });

  test('an edit made offline to a record deleted elsewhere comes back', async () => {
    const { clock, laptop, phone } = setup();
    laptop.write('t2', tournamentData('t2'));
    await laptop.sync();
    await phone.sync();
    clock.now += 1000;
    laptop.write('t2', undefined);
    await laptop.sync();
    clock.now += 1000;
    phone.write('t2', tournamentData('t2', 'edited after the delete'));
    await phone.sync();
    expect(phone.name('t2')).toBe('edited after the delete');
    await laptop.sync();
    expect(laptop.name('t2')).toBe('edited after the delete');
  });

  test('a delete retried after a 409 stays conditional (Codex BM-8 review)', async () => {
    const { clock, store, laptop, phone } = setup();
    const tablet = device('alice', store, clock);
    laptop.write('t1', tournamentData('t1', 'original'));
    await laptop.sync();
    await phone.sync();
    await tablet.sync();

    clock.now += 1000;
    tablet.write('t1', tournamentData('t1', 'tablet edit (older than the delete)'));
    clock.now += 1000;
    laptop.write('t1', undefined);
    clock.now += 1000;
    // The tablet's older edit lands after the laptop listed, so the laptop's delete gets a 409.
    // The delete is newer, so it is retried; before the retry the phone saves an even newer edit.
    let retried = false;
    const racing: SyncApi = {
      ...interceptOnce(laptop.api, 'list', async () => {
        await tablet.sync();
      }),
      remove: async (collection, id, base) => {
        const result = await laptop.api.remove(collection, id, base);
        if (!result.ok && result.status === 409 && !retried) {
          retried = true;
          clock.now += 1000;
          phone.write('t1', tournamentData('t1', 'phone edit (newest)'));
          await phone.sync();
        }
        return result;
      },
    };
    await laptop.sync({ api: racing });
    expect(retried).toBe(true);
    // The retry named the revision it compared, so it couldn't delete the phone's newer edit
    const row = await store.get('tournaments', 'alice', 't1');
    expect((row?.data as { name: string }).name).toBe('phone edit (newest)');
    // ...and the laptop, whose delete lost to the newer edit, gets that edit back
    expect(laptop.name('t1')).toBe('phone edit (newest)');
  });

  test('a re-created row is downloaded instead of looking unchanged (Codex BM-8 review)', async () => {
    const { clock, store, laptop, phone } = setup();
    laptop.write('t1', tournamentData('t1', 'original'));
    await laptop.sync();
    await phone.sync();

    // Between the phone's passes the row is deleted and created again: version 1 both times
    clock.now += 1000;
    laptop.write('t1', undefined);
    await laptop.sync();
    clock.now += 1000;
    laptop.write('t1', tournamentData('t1', 'replacement'));
    await laptop.sync();
    expect((await store.get('tournaments', 'alice', 't1'))?.version).toBe(1);

    await phone.sync();
    expect(phone.name('t1')).toBe('replacement');
  });

  test('work for a signed-out account never lands in the next account (Codex BM-8 review)', async () => {
    const { store, laptop } = setup();
    laptop.write('t1', tournamentData('t1', "Alice's"));
    // Bob signs in on this browser while Alice's pass is about to upload
    laptop.switchSession('bob');
    expect(await laptop.sync()).toBe('unauthorized');
    expect(await store.list('tournaments', 'bob')).toEqual([]);
    expect(await store.list('tournaments', 'alice')).toEqual([]);
  });

  test('a cancelled pass stops before its next request and writes nothing locally', async () => {
    const { store, laptop } = setup();
    await store.insert('tournaments', 'alice', { id: 't1', name: 'x', data: tournamentData('t1') });
    let active = true;
    const cancelling = interceptOnce(laptop.api, 'list', () => {
      active = false; // signed out while the list was in flight
    });
    expect(await laptop.sync({ api: cancelling, isActive: () => active })).toBe('cancelled');
    expect(laptop.local.items.size).toBe(0);
  });

  test('records this app cannot read are left alone and recorded for recovery', async () => {
    const { store, phone } = setup();
    const row = await store.insert('tournaments', 'alice', { id: 'future', name: 'x', data: { id: 'future', format: 'from-the-future' } });
    phone.write('future', tournamentData('future', 'local copy'));
    expect(await phone.sync({ shouldUpload: () => false })).toBe('needs-attention');
    expect(phone.name('future')).toBe('local copy');
    expect(phone.state.tracked.future).toBeUndefined();
    expect(phone.state.rejected?.future).toEqual({
      version: row!.version,
      createdAt: row!.createdAt,
      readerVersion: SYNC_READER_VERSION,
    });
  });

  test('offline, signed out and unconfigured passes keep local data and report why', async () => {
    const { laptop, store } = setup();
    laptop.write('t1', tournamentData('t1'));
    laptop.setOnline(false);
    expect(await laptop.sync()).toBe('offline');
    expect(laptop.local.items.has('t1')).toBe(true);

    const local = laptop.local;
    const run = (api: SyncApi) =>
      syncCollection({ collection: 'tournaments', api, local, state: emptyCollectionState(), now: () => T0, shouldUpload: () => true });
    expect((await run(inProcessApi(depsFor(null, store), 'alice'))).outcome).toBe('unauthorized');
    expect((await run(inProcessApi(depsFor('alice', null), 'alice'))).outcome).toBe('unavailable');
    expect(store.rows.size).toBe(0);

    laptop.setOnline(true);
    expect(await laptop.sync()).toBe('synced');
    expect(store.rows.size).toBe(1);
  });

  test("another account never sees or overwrites this account's rows", async () => {
    const { clock, store, laptop } = setup();
    const bobDevice = device('bob', store, clock);
    laptop.write('shared-id', tournamentData('shared-id', 'Alice copy'));
    bobDevice.write('shared-id', tournamentData('shared-id', 'Bob copy'));
    await laptop.sync();
    await bobDevice.sync();
    expect((await store.get('tournaments', 'alice', 'shared-id'))?.name).toBe('Alice copy');
    expect((await store.get('tournaments', 'bob', 'shared-id'))?.name).toBe('Bob copy');
    await laptop.sync();
    expect(laptop.name('shared-id')).toBe('Alice copy');
  });

  test('server stores the edit time, capped at its own clock', async () => {
    const { clock, store, laptop } = setup();
    laptop.write('t1', tournamentData('t1'));
    await laptop.sync();
    clock.now += 60_000;
    const editedAt = clock.now;
    laptop.write('t1', tournamentData('t1', 'edited offline'));
    clock.now += 60_000;
    await laptop.sync();
    expect((await store.get('tournaments', 'alice', 't1'))?.updatedAt).toBe(new Date(editedAt).toISOString());

    const future = await laptop.api.put('tournaments', 't9', tournamentData('t9'), null, clock.now + 86_400_000);
    expect(future.ok && future.value.updatedAt).toBe(new Date(clock.now).toISOString());
  });

  test('oversized or invalid local player lists are never treated as missing or overwritten by sync', async () => {
    // Pure planning check: tracked, remote, and pending ids in invalidLocalIds are skipped
    const serverList = {
      ...playerListData('l1', 'League v1'),
      players: Array.from({ length: MAX_PLAYER_LIST_PLAYERS }, (_, i) => ({ name: `Player ${i + 1}` })),
    };
    const trackedState = tracked({ l1: { version: 1, data: serverList } });
    const invalidIds = new Set(['l1']);
    expect(
      planSync({
        local: [],
        state: trackedState,
        remote: [summary('l1', 1)],
        shouldUpload: () => true,
        invalidLocalIds: invalidIds,
      })
    ).toEqual([]);
    expect(
      planSync({
        local: [],
        state: trackedState,
        remote: [summary('l1', 2, T0 + 1000)],
        shouldUpload: () => true,
        invalidLocalIds: invalidIds,
      })
    ).toEqual([]);
    expect(
      planSync({
        local: [],
        state: emptyCollectionState(),
        remote: [summary('l1', 1)],
        shouldUpload: () => true,
        invalidLocalIds: invalidIds,
      })
    ).toEqual([]);
    expect(
      noteLocalChanges(
        { ...emptyCollectionState(), pending: ['p-bad'] },
        [],
        T0 + 1000,
        undefined,
        { invalidLocalIds: new Set(['p-bad']) }
      ).pending
    ).toEqual(['p-bad']);

    // Real localStorage adapter end-to-end through syncCollection
    const globals = globalThis as unknown as Record<string, unknown>;
    const savedWindow = Object.getOwnPropertyDescriptor(globals, 'window');
    const savedLocalStorage = Object.getOwnPropertyDescriptor(globals, 'localStorage');
    const map = new Map<string, string>();
    const fakeStorage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, String(value));
      },
      removeItem: (key: string) => {
        map.delete(key);
      },
      clear: () => {
        map.clear();
      },
      get length() {
        return map.size;
      },
      key: (index: number) => [...map.keys()][index] ?? null,
    };
    const winTarget = new EventTarget();
    globals.localStorage = fakeStorage;
    globals.window = {
      localStorage: fakeStorage,
      addEventListener: winTarget.addEventListener.bind(winTarget),
      removeEventListener: winTarget.removeEventListener.bind(winTarget),
      dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
    };

    try {
      const store = createMemorySyncStore(() => new Date(T0));
      const row = await store.insert('player-lists', 'alice', {
        id: 'l1',
        name: serverList.name,
        data: serverList,
      });
      const validOther = playerListData('l2', 'Small League');
      const oversizedLocal = {
        ...serverList,
        name: 'League Edited Locally',
        players: [...serverList.players, { name: 'Player 1025' }],
      };
      const accountKey = storageKeyFor('player-lists', 'alice');
      fakeStorage.setItem(accountKey, JSON.stringify([oversizedLocal, validOther]));

      const initialState = tracked({
        l1: { version: row!.version, createdAt: row!.createdAt, data: serverList },
      });
      const local = localPlayerListsFor('alice');
      const api = inProcessApi({ getUserId: async () => 'alice', getStore: () => store }, 'alice');

      const pass1 = await syncCollection({
        collection: 'player-lists',
        api,
        local,
        state: initialState,
        now: () => T0 + 1000,
        shouldUpload: () => true,
      });

      // Surfaces error for the skipped oversized list while syncing valid sibling lists
      expect(pass1.outcome).toBe('error');
      expect((await store.get('player-lists', 'alice', 'l2'))?.name).toBe('Small League');

      // Oversized local list is kept untouched in localStorage, server stays at v1, tracking preserved
      const storedAfterPass1 = JSON.parse(fakeStorage.getItem(accountKey) ?? '[]') as {
        id: string;
        name: string;
        players: { name: string }[];
      }[];
      const localL1 = storedAfterPass1.find((entry) => entry.id === 'l1');
      expect(localL1?.name).toBe('League Edited Locally');
      expect(localL1?.players).toHaveLength(MAX_PLAYER_LIST_PLAYERS + 1);
      expect((await store.get('player-lists', 'alice', 'l1'))?.version).toBe(1);
      expect(pass1.state.tracked.l1?.version).toBe(1);

      // Once trimmed back within MAX_PLAYER_LIST_PLAYERS, the edit syncs cleanly
      const trimmedLocal = {
        ...oversizedLocal,
        players: oversizedLocal.players.slice(0, MAX_PLAYER_LIST_PLAYERS),
      };
      fakeStorage.setItem(accountKey, JSON.stringify([trimmedLocal, validOther]));

      const pass2 = await syncCollection({
        collection: 'player-lists',
        api,
        local,
        state: pass1.state,
        now: () => T0 + 2000,
        shouldUpload: () => true,
      });
      expect(pass2.outcome).toBe('synced');
      const serverAfterTrim = await store.get('player-lists', 'alice', 'l1');
      expect(serverAfterTrim?.version).toBe(2);
      expect(serverAfterTrim?.name).toBe('League Edited Locally');
    } finally {
      if (savedWindow) Object.defineProperty(globals, 'window', savedWindow);
      else delete globals.window;
      if (savedLocalStorage) Object.defineProperty(globals, 'localStorage', savedLocalStorage);
      else delete globals.localStorage;
    }
  });

  test('rejected cloud rosters are fetched once per revision, surface needs-attention, keep syncing siblings, and retry on revision or reader changes', async () => {
    const globals = globalThis as unknown as Record<string, unknown>;
    const savedWindow = Object.getOwnPropertyDescriptor(globals, 'window');
    const savedLocalStorage = Object.getOwnPropertyDescriptor(globals, 'localStorage');
    const map = new Map<string, string>();
    const fakeStorage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, String(value));
      },
      removeItem: (key: string) => {
        map.delete(key);
      },
      clear: () => {
        map.clear();
      },
      get length() {
        return map.size;
      },
      key: (index: number) => [...map.keys()][index] ?? null,
    };
    const winTarget = new EventTarget();
    globals.localStorage = fakeStorage;
    globals.window = {
      localStorage: fakeStorage,
      addEventListener: winTarget.addEventListener.bind(winTarget),
      removeEventListener: winTarget.removeEventListener.bind(winTarget),
      dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
    };

    try {
      const store = createMemorySyncStore(() => new Date(T0));
      const oversizedCloudList = {
        ...playerListData('l-over', 'Legacy Large Roster'),
        players: Array.from({ length: MAX_PLAYER_LIST_PLAYERS + 1 }, (_, i) => ({ name: `Player ${i + 1}` })),
      };
      const validSibling1 = playerListData('l-good-1', 'Sibling Roster 1');
      const overRow = await store.insert('player-lists', 'alice', {
        id: 'l-over',
        name: oversizedCloudList.name,
        data: oversizedCloudList,
      });
      await store.insert('player-lists', 'alice', {
        id: 'l-good-1',
        name: validSibling1.name,
        data: validSibling1,
      });

      const baseApi = inProcessApi({ getUserId: async () => 'alice', getStore: () => store }, 'alice');
      const getCounts = new Map<string, number>();
      const countingApi: SyncApi = {
        ...baseApi,
        get: async (collection, id) => {
          getCounts.set(id, (getCounts.get(id) ?? 0) + 1);
          return baseApi.get(collection, id);
        },
      };

      const local = localPlayerListsFor('alice');

      // Pass 1: fetches l-over once, rejects it, records revision, surfaces needs-attention, and syncs l-good-1
      const pass1 = await syncCollection({
        collection: 'player-lists',
        api: countingApi,
        local,
        state: emptyCollectionState(),
        now: () => T0 + 1000,
        shouldUpload: () => true,
      });
      expect(pass1.outcome).toBe('needs-attention');
      expect(getCounts.get('l-over')).toBe(1);
      expect(pass1.state.rejected?.['l-over']).toEqual({
        version: overRow!.version,
        createdAt: overRow!.createdAt,
        readerVersion: SYNC_READER_VERSION,
      });
      expect(local.read().map((item) => item.id)).toEqual(['l-good-1']);

      // Persistence round-trip through parseSyncMeta preserves rejected revisions
      const roundTripped = parseSyncMeta(
        JSON.stringify({
          importChoice: 'declined',
          collections: { tournaments: emptyCollectionState(), 'player-lists': pass1.state },
        })
      ).collections['player-lists'];
      expect(roundTripped.rejected).toEqual(pass1.state.rejected);
      expect(isRejectedRevision(roundTripped.rejected?.['l-over'], overRow!, SYNC_READER_VERSION)).toBe(true);

      // Pass 2 over the same rejected revision: does NOT re-fetch l-over, still returns needs-attention,
      // and still downloads a newly added sibling list
      const validSibling2 = playerListData('l-good-2', 'Sibling Roster 2');
      await store.insert('player-lists', 'alice', {
        id: 'l-good-2',
        name: validSibling2.name,
        data: validSibling2,
      });
      const pass2 = await syncCollection({
        collection: 'player-lists',
        api: countingApi,
        local,
        state: roundTripped,
        now: () => T0 + 2000,
        shouldUpload: () => true,
      });
      expect(pass2.outcome).toBe('needs-attention');
      expect(getCounts.get('l-over')).toBe(1);
      expect(local.read().map((item) => item.id).sort()).toEqual(['l-good-1', 'l-good-2']);

      // Reader version upgrade retries l-over once and records the new readerVersion if still unreadable
      const passReaderUpgrade = await syncCollection({
        collection: 'player-lists',
        api: countingApi,
        local,
        state: pass2.state,
        now: () => T0 + 3000,
        shouldUpload: () => true,
        readerVersion: SYNC_READER_VERSION + 1,
      });
      expect(passReaderUpgrade.outcome).toBe('needs-attention');
      expect(getCounts.get('l-over')).toBe(2);
      expect(passReaderUpgrade.state.rejected?.['l-over']?.readerVersion).toBe(SYNC_READER_VERSION + 1);

      // Server revision update (trimmed to fit cap) triggers one fetch, clears rejection, and returns synced
      const trimmedCloudList = {
        ...oversizedCloudList,
        players: oversizedCloudList.players.slice(0, MAX_PLAYER_LIST_PLAYERS),
      };
      await store.update(
        'player-lists',
        'alice',
        { id: 'l-over', name: trimmedCloudList.name, data: trimmedCloudList },
        { version: overRow!.version, createdAt: overRow!.createdAt }
      );
      const passRecovered = await syncCollection({
        collection: 'player-lists',
        api: countingApi,
        local,
        state: passReaderUpgrade.state,
        now: () => T0 + 4000,
        shouldUpload: () => true,
        readerVersion: SYNC_READER_VERSION + 1,
      });
      expect(passRecovered.outcome).toBe('synced');
      expect(getCounts.get('l-over')).toBe(3);
      expect(passRecovered.state.rejected).toBeUndefined();
      expect(passRecovered.state.tracked['l-over']?.version).toBe(2);
      expect(local.read().map((item) => item.id).sort()).toEqual(['l-good-1', 'l-good-2', 'l-over']);
    } finally {
      if (savedWindow) Object.defineProperty(globals, 'window', savedWindow);
      else delete globals.window;
      if (savedLocalStorage) Object.defineProperty(globals, 'localStorage', savedLocalStorage);
      else delete globals.localStorage;
    }
  });

  test('accumulates many rejected cloud records in a single pass while pruning deleted, 404, and recovered entries', async () => {
    const store = createMemorySyncStore(() => new Date(T0));
    const count = 40;
    for (let i = 0; i < count; i++) {
      await store.insert('tournaments', 'alice', {
        id: `bad-${i}`,
        name: `Future Cup ${i}`,
        data: { id: `bad-${i}`, format: 'from-the-future' },
      });
    }
    const recovered = tournamentData('recovered-1', 'Recovered Cup');
    await store.insert('tournaments', 'alice', {
      id: 'recovered-1',
      name: recovered.name,
      data: recovered,
    });
    await store.insert('tournaments', 'alice', {
      id: 'gone-mid-pass',
      name: 'Vanishing Cup',
      data: { id: 'gone-mid-pass', format: 'from-the-future' },
    });

    const items = new Map<string, unknown>();
    const local: LocalCollection = {
      read: () => [...items].map(([id, data]) => ({ id, data })),
      apply({ upsert, remove }) {
        const { tournaments: valid, rejected } = tournamentsFromRecords(upsert);
        for (const t of valid) items.set(t.id, serializeTournament(t));
        for (const id of remove) items.delete(id);
        return { rejected, saved: true };
      },
    };

    const baseApi = inProcessApi({ getUserId: async () => 'alice', getStore: () => store }, 'alice');
    const getCounts = new Map<string, number>();
    const api: SyncApi = {
      ...baseApi,
      get: async (collection, id) => {
        getCounts.set(id, (getCounts.get(id) ?? 0) + 1);
        if (id === 'gone-mid-pass') return { ok: false, status: 404 };
        return baseApi.get(collection, id);
      },
    };

    const initialState: CollectionSyncState = {
      ...emptyCollectionState(),
      rejected: {
        'deleted-before-list': { version: 1, createdAt: C0, readerVersion: SYNC_READER_VERSION },
        'recovered-1': { version: 1, createdAt: C0, readerVersion: SYNC_READER_VERSION - 1 },
        'gone-mid-pass': { version: 1, createdAt: C0, readerVersion: SYNC_READER_VERSION - 1 },
      },
    };

    const pass1 = await syncCollection({
      collection: 'tournaments',
      api,
      local,
      state: initialState,
      now: () => T0 + 1000,
      shouldUpload: () => true,
    });

    expect(pass1.outcome).toBe('needs-attention');
    expect(items.has('recovered-1')).toBe(true);
    expect(pass1.state.tracked['recovered-1']?.version).toBe(1);
    expect(Object.keys(pass1.state.rejected ?? {}).sort()).toEqual(
      Array.from({ length: count }, (_, i) => `bad-${i}`).sort()
    );
    expect(pass1.state.rejected?.['deleted-before-list']).toBeUndefined();
    expect(pass1.state.rejected?.['recovered-1']).toBeUndefined();
    expect(pass1.state.rejected?.['gone-mid-pass']).toBeUndefined();

    // Second pass skips all recorded rejections and does not re-fetch any of them
    await store.remove('tournaments', 'alice', 'gone-mid-pass');
    const pass2 = await syncCollection({
      collection: 'tournaments',
      api,
      local,
      state: pass1.state,
      now: () => T0 + 2000,
      shouldUpload: () => true,
    });
    expect(pass2.outcome).toBe('needs-attention');
    for (let i = 0; i < count; i++) {
      expect(getCounts.get(`bad-${i}`)).toBe(1);
    }
  });

  test('server clamping on PUT from an older client causes no re-upload loop and converges with newer clients', async () => {
    const { clock, store, laptop, phone } = setup();

    // Simulate an older client sending unclamped names directly via PUT
    const overTournament = tournamentData('t-old-client', 'T'.repeat(MAX_NAME_LENGTH + 70), {
      players: [
        { id: 'p1', name: `${'P'.repeat(MAX_NAME_LENGTH - 1)}😀end`, seed: 1 },
        { id: 'p2', name: 'Bob', seed: 2 },
      ],
    });
    laptop.write('t-old-client', overTournament);

    let putCalls = 0;
    let getCalls = 0;
    const countingLaptopApi: SyncApi = {
      ...laptop.api,
      put: async (...args) => {
        putCalls++;
        return laptop.api.put(...args);
      },
      get: async (...args) => {
        getCalls++;
        return laptop.api.get(...args);
      },
    };

    expect(await laptop.sync({ api: countingLaptopApi })).toBe('synced');
    expect(putCalls).toBe(1);
    expect(getCalls).toBe(0);

    // Server stored the clamped copy
    const stored = await store.get('tournaments', 'alice', 't-old-client');
    expect(stored?.version).toBe(1);
    expect(stored?.name).toBe('T'.repeat(MAX_NAME_LENGTH));
    expect((stored?.data as { name: string }).name).toBe('T'.repeat(MAX_NAME_LENGTH));
    expect((stored?.data as { players: Array<{ name: string }> }).players[0].name).toBe(
      'P'.repeat(MAX_NAME_LENGTH - 1)
    );

    // Subsequent passes on the older client do NOT re-upload or conflict
    clock.now += 1000;
    expect(await laptop.sync({ api: countingLaptopApi })).toBe('synced');
    expect(putCalls).toBe(1);
    expect(getCalls).toBe(0);
    expect((await store.get('tournaments', 'alice', 't-old-client'))?.version).toBe(1);

    // A newer client pulls the clamped record and settles with zero follow-up requests
    let phonePuts = 0;
    let phoneGets = 0;
    const countingPhoneApi: SyncApi = {
      ...phone.api,
      put: async (...args) => {
        phonePuts++;
        return phone.api.put(...args);
      },
      get: async (...args) => {
        phoneGets++;
        return phone.api.get(...args);
      },
    };
    expect(await phone.sync({ api: countingPhoneApi })).toBe('synced');
    expect(phoneGets).toBe(1);
    expect(phonePuts).toBe(0);
    expect(phone.name('t-old-client')).toBe('T'.repeat(MAX_NAME_LENGTH));

    clock.now += 1000;
    expect(await phone.sync({ api: countingPhoneApi })).toBe('synced');
    expect(phoneGets).toBe(1);
    expect(phonePuts).toBe(0);
  });

  test('downloading legacy cloud records with over-long names clamps them on apply without rejecting or looping', async () => {
    const globals = globalThis as unknown as Record<string, unknown>;
    const savedWindow = Object.getOwnPropertyDescriptor(globals, 'window');
    const savedLocalStorage = Object.getOwnPropertyDescriptor(globals, 'localStorage');
    const map = new Map<string, string>();
    const fakeStorage: Storage = {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => {
        map.set(key, String(value));
      },
      removeItem: (key) => {
        map.delete(key);
      },
      clear: () => {
        map.clear();
      },
      get length() {
        return map.size;
      },
      key: (index) => [...map.keys()][index] ?? null,
    };
    const winTarget = new EventTarget();
    globals.localStorage = fakeStorage;
    globals.window = {
      localStorage: fakeStorage,
      addEventListener: winTarget.addEventListener.bind(winTarget),
      removeEventListener: winTarget.removeEventListener.bind(winTarget),
      dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
    };

    try {
      const store = createMemorySyncStore(() => new Date(T0));
      // Seed cloud DB directly with pre-cap legacy records containing over-long names
      const legacyCloudTournament = tournamentData('t-cloud-legacy', 'C'.repeat(MAX_NAME_LENGTH + 90), {
        players: [
          { id: 'p1', name: `${'A'.repeat(MAX_NAME_LENGTH - 1)}😀end`, seed: 1 },
          { id: 'p2', name: 'Bob', seed: 2 },
        ],
      });
      const legacyCloudList = {
        ...playerListData('l-cloud-legacy', 'L'.repeat(MAX_NAME_LENGTH + 90)),
        players: [{ name: 'P'.repeat(MAX_NAME_LENGTH + 40) }, { name: 'Ann' }],
      };
      await store.insert('tournaments', 'alice', {
        id: legacyCloudTournament.id,
        name: legacyCloudTournament.name.slice(0, MAX_NAME_LENGTH),
        data: legacyCloudTournament,
      });
      await store.insert('player-lists', 'alice', {
        id: legacyCloudList.id,
        name: legacyCloudList.name.slice(0, MAX_NAME_LENGTH),
        data: legacyCloudList,
      });

      const baseApi = inProcessApi({ getUserId: async () => 'alice', getStore: () => store }, 'alice');
      const counts = { get: 0, put: 0 };
      const api: SyncApi = {
        ...baseApi,
        get: async (c, id) => {
          counts.get++;
          return baseApi.get(c, id);
        },
        put: async (c, id, data, base, editedAt) => {
          counts.put++;
          return baseApi.put(c, id, data, base, editedAt);
        },
      };

      const tournamentItems = new Map<string, unknown>();
      const localTournaments: LocalCollection = {
        read: () => [...tournamentItems].map(([id, data]) => ({ id, data })),
        apply({ upsert, remove }) {
          const { tournaments: valid, rejected } = tournamentsFromRecords(upsert);
          for (const t of valid) tournamentItems.set(t.id, serializeTournament(t));
          for (const id of remove) tournamentItems.delete(id);
          return { rejected, saved: true };
        },
      };
      const localLists = localPlayerListsFor('alice');

      // Pass 1 downloads and clamps both legacy cloud records without rejection
      const tPass1 = await syncCollection({
        collection: 'tournaments',
        api,
        local: localTournaments,
        state: emptyCollectionState(),
        now: () => T0 + 1000,
        shouldUpload: () => true,
      });
      const lPass1 = await syncCollection({
        collection: 'player-lists',
        api,
        local: localLists,
        state: emptyCollectionState(),
        now: () => T0 + 1000,
        shouldUpload: () => true,
      });

      expect(tPass1.outcome).toBe('synced');
      expect(lPass1.outcome).toBe('synced');
      expect(tPass1.state.rejected).toBeUndefined();
      expect(lPass1.state.rejected).toBeUndefined();
      expect(counts).toEqual({ get: 2, put: 0 });

      const downloadedT = tournamentItems.get('t-cloud-legacy') as { name: string; players: Array<{ name: string }> };
      expect(downloadedT.name).toBe('C'.repeat(MAX_NAME_LENGTH));
      expect(downloadedT.players[0].name).toBe('A'.repeat(MAX_NAME_LENGTH - 1));

      const downloadedL = localLists.read()[0]?.data as { name: string; players: Array<{ name: string }> };
      expect(downloadedL.name).toBe('L'.repeat(MAX_NAME_LENGTH));
      expect(downloadedL.players[0].name).toBe('P'.repeat(MAX_NAME_LENGTH));

      // Pass 2 does nothing: no re-download, no re-upload, no dirty state
      const tPass2 = await syncCollection({
        collection: 'tournaments',
        api,
        local: localTournaments,
        state: tPass1.state,
        now: () => T0 + 2000,
        shouldUpload: () => true,
      });
      const lPass2 = await syncCollection({
        collection: 'player-lists',
        api,
        local: localLists,
        state: lPass1.state,
        now: () => T0 + 2000,
        shouldUpload: () => true,
      });
      expect(tPass2.outcome).toBe('synced');
      expect(lPass2.outcome).toBe('synced');
      expect(counts).toEqual({ get: 2, put: 0 });
    } finally {
      if (savedWindow) Object.defineProperty(globals, 'window', savedWindow);
      else delete globals.window;
      if (savedLocalStorage) Object.defineProperty(globals, 'localStorage', savedLocalStorage);
      else delete globals.localStorage;
    }
  });
});
