import { afterEach, describe, expect, test } from 'bun:test';
import { act, createElement, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { SyncProvider, useSync } from '@/components/sync/SyncProvider';
import { TournamentProvider, useTournament } from '@/contexts/TournamentContext';
import { PLAYER_LISTS_STORAGE_KEY, STORAGE_KEY, storageKeyFor } from '@/lib/storage';
import { hashRecord } from '@/lib/sync/hash';
import { createMemorySyncStore } from '@/lib/sync/memory-store';
import { emptySyncMeta, loadSyncMeta, syncMetaKey } from '@/lib/sync/meta';
import type { Tournament } from '@/types/tournament';
import { inProcessApi, playerListData, tournamentData } from './helpers/sync';

interface FakeNode {
  nodeType: number;
  nodeName?: string;
  tagName?: string;
  namespaceURI?: string;
  nodeValue?: string;
  ownerDocument?: FakeDocument;
  childNodes?: FakeNode[];
  firstChild?: FakeNode | null;
  lastChild?: FakeNode | null;
  style?: Record<string, string>;
  attributes?: Record<string, string>;
  setAttribute?: (name: string, value: string) => void;
  removeAttribute?: (name: string) => void;
  getAttribute?: (name: string) => string | null;
  addEventListener?: () => void;
  removeEventListener?: () => void;
  appendChild?: (child: FakeNode) => FakeNode;
  removeChild?: (child: FakeNode) => FakeNode;
  insertBefore?: (child: FakeNode) => FakeNode;
}

interface FakeDocument {
  nodeType: number;
  documentElement: FakeNode;
  body: FakeNode;
  defaultView: FakeWindow;
  visibilityState: 'visible' | 'hidden';
  addEventListener: EventTarget['addEventListener'];
  removeEventListener: EventTarget['removeEventListener'];
  dispatchEvent: EventTarget['dispatchEvent'];
  createElement: (tag: string) => FakeNode;
  createElementNS: (ns: string, tag: string) => FakeNode;
  createTextNode: (text: string) => FakeNode;
  createComment: (text: string) => FakeNode;
}

interface FakeWindow {
  localStorage: Storage;
  document: FakeDocument;
  HTMLIFrameElement: new () => object;
  addEventListener: EventTarget['addEventListener'];
  removeEventListener: EventTarget['removeEventListener'];
  dispatchEvent: EventTarget['dispatchEvent'];
}

function createFakeStorage(): Storage {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, String(value));
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
    clear: () => {
      data.clear();
    },
    get length() {
      return data.size;
    },
    key: (index: number) => [...data.keys()][index] ?? null,
  };
}

function installBrowserEnv() {
  const globals = globalThis as unknown as Record<string, unknown>;
  const saved = {
    window: Object.getOwnPropertyDescriptor(globals, 'window'),
    document: Object.getOwnPropertyDescriptor(globals, 'document'),
    localStorage: Object.getOwnPropertyDescriptor(globals, 'localStorage'),
    navigator: Object.getOwnPropertyDescriptor(globals, 'navigator'),
    IS_REACT_ACT_ENVIRONMENT: Object.getOwnPropertyDescriptor(globals, 'IS_REACT_ACT_ENVIRONMENT'),
  };

  const storage = createFakeStorage();
  const winTarget = new EventTarget();
  const docTarget = new EventTarget();

  const makeElement = (tag: string): FakeNode => {
    const attributes: Record<string, string> = {};
    const node: FakeNode = {
      nodeType: 1,
      nodeName: tag.toUpperCase(),
      tagName: tag.toUpperCase(),
      namespaceURI: 'http://www.w3.org/1999/xhtml',
      childNodes: [],
      firstChild: null,
      lastChild: null,
      style: {},
      attributes,
      setAttribute(name: string, value: string) {
        attributes[name] = value;
      },
      removeAttribute(name: string) {
        delete attributes[name];
      },
      getAttribute(name: string) {
        return name in attributes ? attributes[name] : null;
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      appendChild(child: FakeNode) {
        node.childNodes!.push(child);
        node.firstChild = node.childNodes![0] ?? null;
        node.lastChild = node.childNodes![node.childNodes!.length - 1] ?? null;
        return child;
      },
      removeChild(child: FakeNode) {
        node.childNodes = node.childNodes!.filter((entry) => entry !== child);
        node.firstChild = node.childNodes[0] ?? null;
        node.lastChild = node.childNodes[node.childNodes.length - 1] ?? null;
        return child;
      },
      insertBefore(child: FakeNode) {
        node.childNodes!.push(child);
        node.firstChild = node.childNodes![0] ?? null;
        node.lastChild = node.childNodes![node.childNodes!.length - 1] ?? null;
        return child;
      },
    };
    return node;
  };

  const container = makeElement('div');
  const win: FakeWindow = {
    localStorage: storage,
    document: null as unknown as FakeDocument,
    HTMLIFrameElement: class FakeIFrame {},
    addEventListener: winTarget.addEventListener.bind(winTarget),
    removeEventListener: winTarget.removeEventListener.bind(winTarget),
    dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
  };
  const doc: FakeDocument = {
    nodeType: 9,
    documentElement: container,
    body: container,
    defaultView: win,
    visibilityState: 'visible',
    addEventListener: docTarget.addEventListener.bind(docTarget),
    removeEventListener: docTarget.removeEventListener.bind(docTarget),
    dispatchEvent: docTarget.dispatchEvent.bind(docTarget),
    createElement: (tag: string) => {
      const element = makeElement(tag);
      element.ownerDocument = doc;
      return element;
    },
    createElementNS: (ns: string, tag: string) => {
      const element = makeElement(tag);
      element.namespaceURI = ns;
      element.ownerDocument = doc;
      return element;
    },
    createTextNode: (text: string) => ({ nodeType: 3, nodeValue: text, ownerDocument: doc }),
    createComment: (text: string) => ({ nodeType: 8, nodeValue: text, ownerDocument: doc }),
  };
  win.document = doc;
  container.ownerDocument = doc;

  globals.IS_REACT_ACT_ENVIRONMENT = true;
  globals.window = win;
  globals.document = doc;
  globals.localStorage = storage;
  Object.defineProperty(globals, 'navigator', {
    value: { onLine: true },
    configurable: true,
    writable: true,
  });

  const cleanup = () => {
    for (const [key, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globals, key, descriptor);
      else delete globals[key];
    }
  };

  return { container: container as unknown as Element, storage, cleanup };
}

function createSessionController(initial: { data: unknown; isPending: boolean }) {
  let current = initial;
  const listeners = new Set<() => void>();
  const useSession = () => {
    const [, setTick] = useState(0);
    useEffect(() => {
      const notify = () => setTick((tick) => tick + 1);
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    }, []);
    return current;
  };
  const setSession = (next: { data: unknown; isPending: boolean }) => {
    current = next;
    listeners.forEach((notify) => notify());
  };
  return { useSession, setSession };
}

let activeCleanup: (() => void) | null = null;

afterEach(() => {
  activeCleanup?.();
  activeCleanup = null;
});

describe('legacy storage migration on first sign-in after upgrade', () => {
  test('surfaces migrated tournaments in the active working copy without a reload', async () => {
    const env = installBrowserEnv();
    activeCleanup = env.cleanup;

    const migrated = tournamentData('t1', 'Legacy Synced Cup');
    const guestOnly = tournamentData('g1', 'Guest Cup');
    const store = createMemorySyncStore();
    const row = await store.insert('tournaments', 'alice', {
      id: 't1',
      name: 'Legacy Synced Cup',
      data: migrated,
    });

    // Legacy pre-upgrade state: bookkeeping tracks t1, data lives only in the shared guest key
    const meta = emptySyncMeta();
    meta.importChoice = 'declined';
    meta.collections.tournaments.tracked.t1 = {
      version: row.version,
      createdAt: row.createdAt,
      hash: hashRecord(migrated),
    };
    env.storage.setItem(syncMetaKey('alice'), JSON.stringify(meta));
    env.storage.setItem(STORAGE_KEY, JSON.stringify([migrated, guestOnly]));
    expect(env.storage.getItem(storageKeyFor('tournaments', 'alice'))).toBeNull();

    const session = createSessionController({ data: null, isPending: false });
    let observedTournaments: Tournament[] = [];
    let observedStatus = 'signed-out';

    function Observer() {
      const { tournaments } = useTournament();
      const { status } = useSync();
      observedTournaments = tournaments;
      observedStatus = status;
      return null;
    }

    const root = createRoot(env.container);
    await act(async () => {
      root.render(
        createElement(
          TournamentProvider,
          { useSession: session.useSession },
          createElement(
            SyncProvider,
            {
              useSession: session.useSession,
              createApi: (userId: string) =>
                inProcessApi({ getUserId: async () => userId, getStore: () => store }, userId),
            },
            createElement(Observer)
          )
        )
      );
    });

    expect(observedTournaments.map((t) => t.id).sort()).toEqual(['g1', 't1']);

    // First sign-in after upgrade (no page reload or account switch)
    await act(async () => {
      session.setSession({ data: { user: { id: 'alice' } }, isPending: false });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    expect(observedStatus).toBe('synced');
    expect(observedTournaments.map((t) => ({ id: t.id, name: t.name }))).toContainEqual({
      id: 't1',
      name: 'Legacy Synced Cup',
    });
    expect(observedTournaments.map((t) => t.id).sort()).toEqual(['g1', 't1']);

    const accountStored = JSON.parse(
      env.storage.getItem(storageKeyFor('tournaments', 'alice')) ?? '[]'
    ) as { id: string }[];
    expect(accountStored.map((item) => item.id)).toEqual(['t1']);

    await act(async () => {
      root.unmount();
    });
  });

  test('reloading the account key surfaces same-tab writes without a storage event or reload', async () => {
    const env = installBrowserEnv();
    activeCleanup = env.cleanup;

    const store = createMemorySyncStore();
    const session = createSessionController({
      data: { user: { id: 'alice' } },
      isPending: false,
    });

    let observedTournaments: Tournament[] = [];
    let reloadAccountTournaments: ((expectedUserId?: string) => void) | null = null;

    function Observer() {
      const ctx = useTournament();
      observedTournaments = ctx.tournaments;
      reloadAccountTournaments = ctx.reloadAccountTournaments;
      return null;
    }

    const root = createRoot(env.container);
    await act(async () => {
      root.render(
        createElement(
          TournamentProvider,
          { useSession: session.useSession },
          createElement(
            SyncProvider,
            {
              useSession: session.useSession,
              createApi: (userId: string) =>
                inProcessApi({ getUserId: async () => userId, getStore: () => store }, userId),
            },
            createElement(Observer)
          )
        )
      );
    });

    expect(observedTournaments).toEqual([]);

    // Same-tab write to the account key (does not fire a window storage event)
    const lateMigrated = tournamentData('t-late', 'Migrated After Mount');
    env.storage.setItem(storageKeyFor('tournaments', 'alice'), JSON.stringify([lateMigrated]));

    await act(async () => {
      reloadAccountTournaments?.('alice');
    });

    expect(observedTournaments.map((t) => ({ id: t.id, name: t.name }))).toEqual([
      { id: 't-late', name: 'Migrated After Mount' },
    ]);

    await act(async () => {
      root.unmount();
    });
  });

  test('defers legacy unhashed pending tournaments and player lists until owner confirmation instead of uploading silently', async () => {
    const env = installBrowserEnv();
    activeCleanup = env.cleanup;

    const pendingTournament = tournamentData('t-pending', 'Legacy Offline Cup');
    const pendingList = playerListData('l-pending', 'Legacy Offline Roster');
    const store = createMemorySyncStore();

    // Legacy pre-upgrade state: only pending IDs recorded without tracked or change hashes
    const meta = emptySyncMeta();
    meta.importChoice = 'imported';
    meta.collections.tournaments.pending = ['t-pending'];
    meta.collections['player-lists'].pending = ['l-pending'];
    env.storage.setItem(syncMetaKey('alice'), JSON.stringify(meta));
    env.storage.setItem(STORAGE_KEY, JSON.stringify([pendingTournament]));
    env.storage.setItem(PLAYER_LISTS_STORAGE_KEY, JSON.stringify([pendingList]));

    const session = createSessionController({ data: null, isPending: false });
    let observedTournaments: Tournament[] = [];
    let observedStatus = 'signed-out';

    function Observer() {
      const { tournaments } = useTournament();
      const { status } = useSync();
      observedTournaments = tournaments;
      observedStatus = status;
      return null;
    }

    const root = createRoot(env.container);
    await act(async () => {
      root.render(
        createElement(
          TournamentProvider,
          { useSession: session.useSession },
          createElement(
            SyncProvider,
            {
              useSession: session.useSession,
              createApi: (userId: string) =>
                inProcessApi({ getUserId: async () => userId, getStore: () => store }, userId),
            },
            createElement(Observer)
          )
        )
      );
    });

    // Sign in: migration does NOT copy unhashed legacy pending records into account storage or upload them
    await act(async () => {
      session.setSession({ data: { user: { id: 'alice' } }, isPending: false });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

    expect(observedStatus).toBe('synced');
    // Still visible locally from guest storage, but not copied to account storage or uploaded to cloud
    expect(observedTournaments.map((t) => ({ id: t.id, name: t.name }))).toEqual([
      { id: 't-pending', name: 'Legacy Offline Cup' },
    ]);
    expect(env.storage.getItem(storageKeyFor('tournaments', 'alice'))).toBeNull();
    expect(env.storage.getItem(storageKeyFor('player-lists', 'alice'))).toBeNull();
    expect(await store.get('tournaments', 'alice', 't-pending')).toBeNull();
    expect(await store.get('player-lists', 'alice', 'l-pending')).toBeNull();

    const metaAfterPass = loadSyncMeta(env.storage, 'alice');
    expect(metaAfterPass.collections.tournaments.pending).toEqual([]);
    expect(metaAfterPass.collections.tournaments.legacyPending).toEqual(['t-pending']);
    expect(metaAfterPass.collections['player-lists'].pending).toEqual([]);
    expect(metaAfterPass.collections['player-lists'].legacyPending).toEqual(['l-pending']);

    await act(async () => {
      root.unmount();
    });
  });

  test('deleting a legacy-migrated tournament does not make the old guest copy visible again while preserving distinct guest edits', async () => {
    const env = installBrowserEnv();
    activeCleanup = env.cleanup;

    const syncedCopy = tournamentData('t1', 'Legacy Synced Cup');
    const cloudOther = tournamentData('t2', 'Cloud Version');
    const guestEditedOther = tournamentData('t2', 'Distinct Guest Edit');
    const guestOnly = tournamentData('g1', 'Guest Only Cup');

    const store = createMemorySyncStore();
    const row1 = await store.insert('tournaments', 'alice', {
      id: 't1',
      name: 'Legacy Synced Cup',
      data: syncedCopy,
    });
    const row2 = await store.insert('tournaments', 'alice', {
      id: 't2',
      name: 'Cloud Version',
      data: cloudOther,
    });

    const meta = emptySyncMeta();
    meta.importChoice = 'declined';
    meta.collections.tournaments.tracked.t1 = {
      version: row1.version,
      createdAt: row1.createdAt,
      hash: hashRecord(syncedCopy),
    };
    meta.collections.tournaments.tracked.t2 = {
      version: row2.version,
      createdAt: row2.createdAt,
      hash: hashRecord(cloudOther),
    };
    env.storage.setItem(syncMetaKey('alice'), JSON.stringify(meta));
    env.storage.setItem(STORAGE_KEY, JSON.stringify([syncedCopy, guestEditedOther, guestOnly]));

    const session = createSessionController({ data: null, isPending: false });
    let observedTournaments: Tournament[] = [];
    let deleteTournamentFn: ((id: string) => void) | null = null;
    let triggerSync: (() => void) | null = null;

    function Observer() {
      const ctx = useTournament();
      const { syncNow } = useSync();
      observedTournaments = ctx.tournaments;
      deleteTournamentFn = ctx.deleteTournament;
      triggerSync = syncNow;
      return null;
    }

    const root = createRoot(env.container);
    await act(async () => {
      root.render(
        createElement(
          TournamentProvider,
          { useSession: session.useSession },
          createElement(
            SyncProvider,
            {
              useSession: session.useSession,
              createApi: (userId: string) =>
                inProcessApi({ getUserId: async () => userId, getStore: () => store }, userId),
            },
            createElement(Observer)
          )
        )
      );
    });

    // Sign in: t1 migrates and is removed from guest storage; distinct guest-edited t2 and g1 remain in guest storage
    await act(async () => {
      session.setSession({ data: { user: { id: 'alice' } }, isPending: false });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

    expect(observedTournaments.map((t) => ({ id: t.id, name: t.name })).sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: 'g1', name: 'Guest Only Cup' },
      { id: 't1', name: 'Legacy Synced Cup' },
      { id: 't2', name: 'Cloud Version' },
    ]);

    // Delete t1 while signed in and sync the delete to the server
    await act(async () => {
      deleteTournamentFn?.('t1');
    });
    await act(async () => {
      triggerSync?.();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

    expect(await store.get('tournaments', 'alice', 't1')).toBeNull();
    expect(loadSyncMeta(env.storage, 'alice').collections.tournaments.tracked.t1).toBeUndefined();
    expect(observedTournaments.map((t) => t.id).sort()).toEqual(['g1', 't2']);

    // Signing out leaves the distinct guest-edited t2 and g1 visible, but never resurrects deleted t1
    await act(async () => {
      session.setSession({ data: null, isPending: false });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(observedTournaments.map((t) => ({ id: t.id, name: t.name })).sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: 'g1', name: 'Guest Only Cup' },
      { id: 't2', name: 'Distinct Guest Edit' },
    ]);

    await act(async () => {
      root.unmount();
    });
  });
});
