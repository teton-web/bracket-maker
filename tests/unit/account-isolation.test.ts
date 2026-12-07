import { afterEach, describe, expect, test } from 'bun:test';
import { act, createElement, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BackupRestoreModal } from '@/components/backup/BackupRestoreModal';
import { SyncProvider, useSync } from '@/components/sync/SyncProvider';
import { TournamentProvider } from '@/contexts/TournamentContext';
import type { BackupData } from '@/lib/backup';
import { PLAYER_LISTS_STORAGE_KEY, STORAGE_KEY, storageKeyFor } from '@/lib/storage';
import { createMemorySyncStore } from '@/lib/sync/memory-store';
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
  listeners?: Map<string, Set<(event: unknown) => void>>;
  disabled?: boolean;
  setAttribute?: (name: string, value: string) => void;
  removeAttribute?: (name: string) => void;
  getAttribute?: (name: string) => string | null;
  addEventListener?: (type: string, listener: (event: unknown) => void) => void;
  removeEventListener?: (type: string, listener: (event: unknown) => void) => void;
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
    const listeners = new Map<string, Set<(event: unknown) => void>>();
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
      listeners,
      setAttribute(name: string, value: string) {
        attributes[name] = value;
      },
      removeAttribute(name: string) {
        delete attributes[name];
      },
      getAttribute(name: string) {
        return name in attributes ? attributes[name] : null;
      },
      addEventListener(type: string, listener: (event: unknown) => void) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(listener);
      },
      removeEventListener(type: string, listener: (event: unknown) => void) {
        listeners.get(type)?.delete(listener);
      },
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

describe('account-bound backup confirmation modal', () => {
  test('closes and refuses restore when the active session switches away from the initiating account', async () => {
    const env = installBrowserEnv();
    activeCleanup = env.cleanup;

    const bobInitialTournaments = JSON.stringify([tournamentData('bob-t1', 'Bob Existing Cup')]);
    const bobInitialLists = JSON.stringify([playerListData('bob-l1', 'Bob Existing Roster')]);
    env.storage.setItem(storageKeyFor('tournaments', 'bob'), bobInitialTournaments);
    env.storage.setItem(storageKeyFor('player-lists', 'bob'), bobInitialLists);
    env.storage.setItem(STORAGE_KEY, JSON.stringify([tournamentData('guest-t1', 'Guest Existing Cup')]));
    env.storage.setItem(PLAYER_LISTS_STORAGE_KEY, JSON.stringify([playerListData('guest-l1', 'Guest Existing Roster')]));

    const store = createMemorySyncStore();
    const session = createSessionController({ data: { user: { id: 'alice' } }, isPending: false });

    const aliceBackup: BackupData = {
      version: 1,
      exportedAt: '2026-11-29T10:00:00.000Z',
      appName: 'bracket-maker',
      data: {
        tournaments: [tournamentData('alice-t1', 'Alice Private Backup') as BackupData['data']['tournaments'][number]],
        playerLists: [playerListData('alice-l1', 'Alice Private Roster') as BackupData['data']['playerLists'][number]],
      },
    };

    let closeCalls = 0;
    let restoreCompleteCalls = 0;
    let openModal!: () => void;

    function ModalHost() {
      const { userId } = useSync();
      const [modalOwner, setModalOwner] = useState<string | null | undefined>(undefined);
      openModal = () => setModalOwner(userId);
      if (modalOwner === undefined) return null;
      return createElement(BackupRestoreModal, {
        isOpen: true,
        onClose: () => {
          closeCalls++;
          setModalOwner(undefined);
        },
        backup: aliceBackup,
        expectedOwnerId: modalOwner,
        onRestoreComplete: () => {
          restoreCompleteCalls++;
        },
      });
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
            createElement(ModalHost)
          )
        )
      );
    });

    // Open confirmation modal while Alice is the active session
    await act(async () => {
      openModal();
    });
    expect(closeCalls).toBe(0);

    // Session switches from Alice to Bob while confirmation modal is open
    await act(async () => {
      session.setSession({ data: { user: { id: 'bob' } }, isPending: false });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    // Modal closes automatically and writes nothing to Bob or Guest storage
    expect(closeCalls).toBe(1);
    expect(restoreCompleteCalls).toBe(0);
    expect(env.storage.getItem(storageKeyFor('tournaments', 'bob'))).toBe(bobInitialTournaments);
    expect(env.storage.getItem(storageKeyFor('player-lists', 'bob'))).toBe(bobInitialLists);
    expect(env.storage.getItem(STORAGE_KEY)).not.toContain('Alice Private Backup');
    expect(env.storage.getItem(PLAYER_LISTS_STORAGE_KEY)).not.toContain('Alice Private Roster');

    await act(async () => {
      root.unmount();
    });
  });
});
