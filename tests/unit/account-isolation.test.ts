import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { act, createElement, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AppRouterContext, type AppRouterInstance } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import NewTournamentPage from '@/app/tournament/new/page';
import { BackupRestoreModal } from '@/components/backup/BackupRestoreModal';
import { Header } from '@/components/layout/Header';
import { SyncProvider, useSync } from '@/components/sync/SyncProvider';
import { TournamentProvider, useTournament } from '@/contexts/TournamentContext';
import { authClient } from '@/lib/auth/client';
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
  classList?: { add: (...names: string[]) => void; remove: (...names: string[]) => void };
  attributes?: Record<string, string>;
  listeners?: Map<string, Set<(event: unknown) => void>>;
  disabled?: boolean;
  value?: string;
  textContent?: string;
  click?: () => void;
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
  location: { href: string };
  HTMLIFrameElement: new () => object;
  matchMedia: (query: string) => {
    matches: boolean;
    media: string;
    addEventListener: () => void;
    removeEventListener: () => void;
  };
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
      classList: { add: () => {}, remove: () => {} },
      attributes,
      listeners,
      value: '',
      click() {},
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
    if (tag.toLowerCase() === 'select') {
      Object.defineProperty(node, 'options', {
        get: () => node.childNodes ?? [],
      });
    }
    return node;
  };

  const container = makeElement('div');
  const win: FakeWindow = {
    localStorage: storage,
    document: null as unknown as FakeDocument,
    location: { href: 'http://localhost/' },
    HTMLIFrameElement: class FakeIFrame {},
    matchMedia: (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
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

type InspectedNode = FakeNode & Record<string, unknown>;

function walkNodes(node: InspectedNode, predicate: (n: InspectedNode) => boolean, out: InspectedNode[] = []): InspectedNode[] {
  if (predicate(node)) out.push(node);
  for (const child of (node.childNodes ?? []) as InspectedNode[]) {
    walkNodes(child, predicate, out);
  }
  return out;
}

function textOfNode(node: InspectedNode): string {
  if (node.nodeType === 3) return node.nodeValue ?? '';
  const children = ((node.childNodes ?? []) as InspectedNode[]).map(textOfNode).join('');
  return children || (typeof node.textContent === 'string' ? node.textContent : '');
}

function reactPropsOf(node: InspectedNode): Record<string, unknown> | null {
  const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
  return key ? (node[key] as Record<string, unknown>) : null;
}

function fakeRouter(): AppRouterInstance {
  return {
    back: () => {},
    forward: () => {},
    refresh: () => {},
    push: () => {},
    replace: () => {},
    prefetch: () => {},
  };
}

describe('account-scoped new-tournament PlayerForm and Header backup file picker', () => {
  test('new-tournament PlayerForm clears an unsubmitted player name when the active account switches', async () => {
    const env = installBrowserEnv();
    activeCleanup = env.cleanup;

    const store = createMemorySyncStore();
    const session = createSessionController({ data: { user: { id: 'alice' } }, isPending: false });

    const root = createRoot(env.container);
    await act(async () => {
      root.render(
        createElement(
          AppRouterContext.Provider,
          { value: fakeRouter() },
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
              createElement(NewTournamentPage)
            )
          )
        )
      );
    });

    const containerNode = env.container as unknown as InspectedNode;
    const findPlayerInput = () =>
      walkNodes(
        containerNode,
        (n) => n.tagName === 'INPUT' && n.attributes?.placeholder === 'Enter player name'
      )[0];
    const findPlayerForm = () => walkNodes(containerNode, (n) => n.tagName === 'FORM')[0];

    const aliceInput = findPlayerInput();
    expect(aliceInput).toBeDefined();

    // Account A types a player name without submitting it
    await act(async () => {
      const onChange = reactPropsOf(aliceInput)?.onChange as ((e: { target: { value: string } }) => void) | undefined;
      onChange?.({ target: { value: 'Alice Unsubmitted' } });
    });
    expect(findPlayerInput()?.value).toBe('Alice Unsubmitted');

    // Account switches to Bob
    await act(async () => {
      session.setSession({ data: { user: { id: 'bob' } }, isPending: false });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    // PlayerForm remounted for Bob with an empty input
    const bobInput = findPlayerInput();
    expect(bobInput).toBeDefined();
    expect(bobInput?.value).toBe('');

    // Submitting the form under Bob does not add Alice's unsubmitted name
    await act(async () => {
      const form = findPlayerForm();
      const onSubmit = reactPropsOf(form)?.onSubmit as ((e: { preventDefault: () => void }) => void) | undefined;
      onSubmit?.({ preventDefault: () => {} });
    });
    expect(textOfNode(containerNode)).not.toContain('Alice Unsubmitted');

    await act(async () => {
      root.unmount();
    });
  });

  test('Header discards backup file selections when the initiator is missing or the account switched while the picker was open', async () => {
    const env = installBrowserEnv();
    activeCleanup = env.cleanup;

    const store = createMemorySyncStore();
    const session = createSessionController({ data: { user: { id: 'alice' } }, isPending: false });
    const useSessionSpy = spyOn(authClient, 'useSession').mockImplementation((() => ({
      ...session.useSession(),
      error: null,
      refetch: async () => {},
    })) as unknown as typeof authClient.useSession);

    const savedFileReader = Object.getOwnPropertyDescriptor(globalThis, 'FileReader');
    class SyncFileReader {
      result: string | null = null;
      onload: ((e: { target: { result: string } }) => void) | null = null;
      onerror: (() => void) | null = null;
      readAsText(file: { text?: () => Promise<string>; _content?: string }) {
        const content = file._content ?? '';
        this.result = content;
        queueMicrotask(() => {
          this.onload?.({ target: { result: content } });
        });
      }
    }
    Object.defineProperty(globalThis, 'FileReader', {
      value: SyncFileReader,
      configurable: true,
      writable: true,
    });

    const aliceBackupJson = JSON.stringify({
      version: 1,
      exportedAt: '2026-11-29T10:00:00.000Z',
      appName: 'bracket-maker',
      data: {
        tournaments: [tournamentData('alice-t1', 'Alice Picker Backup')],
        playerLists: [],
      },
    });
    const bobBackupJson = JSON.stringify({
      version: 1,
      exportedAt: '2026-11-29T10:00:00.000Z',
      appName: 'bracket-maker',
      data: {
        tournaments: [tournamentData('bob-t1', 'Bob Fresh Backup')],
        playerLists: [],
      },
    });

    try {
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
              createElement(Header)
            )
          )
        );
      });

      const containerNode = env.container as unknown as InspectedNode;
      const findImportButton = () =>
        walkNodes(
          containerNode,
          (n) =>
            n.tagName === 'BUTTON' &&
            (n.attributes?.['aria-label'] === 'Import backup' || reactPropsOf(n)?.['aria-label'] === 'Import backup')
        )[0];
      const findFileInput = () =>
        walkNodes(
          containerNode,
          (n) =>
            n.tagName === 'INPUT' &&
            (n.type === 'file' || n.attributes?.type === 'file') &&
            (n.accept === '.json' || n.attributes?.accept === '.json')
        )[0];

      // 1. Missing initiator: firing file selection without opening via Import backup is discarded
      await act(async () => {
        const input = findFileInput();
        const onChange = reactPropsOf(input)?.onChange as
          | ((e: { target: { files: unknown[]; value: string } }) => Promise<void>)
          | undefined;
        await onChange?.({
          target: { files: [{ name: 'alice.json', _content: aliceBackupJson }], value: 'alice.json' },
        });
      });
      expect(textOfNode(containerNode)).not.toContain('Restore Backup');

      // 2. Initiated under Alice, then account switches to Bob before a file is picked
      await act(async () => {
        const importBtn = findImportButton();
        const onClick = reactPropsOf(importBtn)?.onClick as (() => void) | undefined;
        onClick?.();
      });
      await act(async () => {
        session.setSession({ data: { user: { id: 'bob' } }, isPending: false });
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      await act(async () => {
        const input = findFileInput();
        const target = { files: [{ name: 'alice.json', _content: aliceBackupJson }], value: 'alice.json' };
        const onChange = reactPropsOf(input)?.onChange as ((e: { target: typeof target }) => Promise<void>) | undefined;
        await onChange?.({ target });
        expect(target.value).toBe('');
      });
      expect(textOfNode(containerNode)).not.toContain('Restore Backup');

      // 3. Initiated cleanly under Bob: selection is accepted and opens confirmation for Bob
      await act(async () => {
        const importBtn = findImportButton();
        const onClick = reactPropsOf(importBtn)?.onClick as (() => void) | undefined;
        onClick?.();
      });
      await act(async () => {
        const input = findFileInput();
        const onChange = reactPropsOf(input)?.onChange as
          | ((e: { target: { files: unknown[]; value: string } }) => Promise<void>)
          | undefined;
        await onChange?.({
          target: { files: [{ name: 'bob.json', _content: bobBackupJson }], value: 'bob.json' },
        });
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(textOfNode(containerNode)).toContain('Restore Backup');

      await act(async () => {
        root.unmount();
      });
    } finally {
      useSessionSpy.mockRestore();
      if (savedFileReader) Object.defineProperty(globalThis, 'FileReader', savedFileReader);
      else delete (globalThis as unknown as Record<string, unknown>).FileReader;
    }
  });

  test('Header omits backup export and import controls on /t/* share paths and renders them on /', async () => {
    const env = installBrowserEnv();
    activeCleanup = env.cleanup;

    env.storage.setItem(STORAGE_KEY, JSON.stringify([tournamentData('guest-t1', 'Guest Private Cup')]));
    env.storage.setItem(PLAYER_LISTS_STORAGE_KEY, JSON.stringify([playerListData('guest-l1', 'Guest Roster')]));

    const store = createMemorySyncStore();
    const session = createSessionController({ data: { user: { id: 'alice' } }, isPending: false });
    const useSessionSpy = spyOn(authClient, 'useSession').mockImplementation((() => ({
      ...session.useSession(),
      error: null,
      refetch: async () => {},
    })) as unknown as typeof authClient.useSession);

    const renderAtPath = async (pathname: string) => {
      const root = createRoot(env.container);
      await act(async () => {
        root.render(
          createElement(
            PathnameContext.Provider,
            { value: pathname },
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
                createElement(Header)
              )
            )
          )
        );
      });

      const containerNode = env.container as unknown as InspectedNode;
      const exportButtons = walkNodes(
        containerNode,
        (n) =>
          n.tagName === 'BUTTON' &&
          (n.attributes?.['aria-label'] === 'Export backup' || reactPropsOf(n)?.['aria-label'] === 'Export backup')
      );
      const importButtons = walkNodes(
        containerNode,
        (n) =>
          n.tagName === 'BUTTON' &&
          (n.attributes?.['aria-label'] === 'Import backup' || reactPropsOf(n)?.['aria-label'] === 'Import backup')
      );
      const fileInputs = walkNodes(
        containerNode,
        (n) =>
          n.tagName === 'INPUT' &&
          (n.type === 'file' || n.attributes?.type === 'file') &&
          (n.accept === '.json' || n.attributes?.accept === '.json')
      );

      await act(async () => {
        root.unmount();
      });

      return {
        exportCount: exportButtons.length,
        importCount: importButtons.length,
        fileInputCount: fileInputs.length,
      };
    };

    try {
      for (const sharePath of ['/t/SynthSlug01234567890AB', '/t/missing', '/t']) {
        expect(await renderAtPath(sharePath)).toEqual({
          exportCount: 0,
          importCount: 0,
          fileInputCount: 0,
        });
      }

      const homeCounts = await renderAtPath('/');
      expect(homeCounts.exportCount).toBeGreaterThan(0);
      expect(homeCounts.importCount).toBeGreaterThan(0);
      expect(homeCounts.fileInputCount).toBe(1);
    } finally {
      useSessionSpy.mockRestore();
    }
  });

  test('TournamentProvider falls back to in-memory state when window.localStorage throws SecurityError', async () => {
    const env = installBrowserEnv();
    activeCleanup = env.cleanup;

    const win = globalThis.window as unknown as Record<string, unknown>;
    Object.defineProperty(win, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('Storage access is denied.', 'SecurityError');
      },
    });
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('Storage access is denied.', 'SecurityError');
      },
    });

    const session = createSessionController({ data: null, isPending: false });
    let api!: ReturnType<typeof useTournament>;
    function Probe() {
      api = useTournament();
      return null;
    }

    const root = createRoot(env.container);
    await act(async () => {
      root.render(
        createElement(
          PathnameContext.Provider,
          { value: '/' },
          createElement(TournamentProvider, { useSession: session.useSession }, createElement(Probe))
        )
      );
    });

    // Guest writes must not throw and must update in-memory state
    let createdGuestId = '';
    await act(async () => {
      const created = api.createTournament(
        'Memory Guest Cup',
        [
          { id: 'p1', name: 'Alice', seed: 1 },
          { id: 'p2', name: 'Bob', seed: 2 },
        ],
        'single-elimination'
      );
      createdGuestId = created.id;
    });
    expect(api.tournaments.some((t) => t.id === createdGuestId)).toBe(true);

    await act(async () => {
      api.updateTournament({ ...api.tournaments[0], name: 'Memory Guest Cup Updated' });
    });
    expect(api.tournaments.find((t) => t.id === createdGuestId)?.name).toBe('Memory Guest Cup Updated');

    // Account writes and applySyncedTournaments must also tolerate blocked localStorage
    await act(async () => {
      session.setSession({ data: { user: { id: 'alice' } }, isPending: false });
    });

    let createdAccountId = '';
    await act(async () => {
      const created = api.createTournament(
        'Memory Account Cup',
        [
          { id: 'p1', name: 'Alice', seed: 1 },
          { id: 'p2', name: 'Bob', seed: 2 },
        ],
        'single-elimination'
      );
      createdAccountId = created.id;
    });
    expect(api.tournaments.some((t) => t.id === createdAccountId)).toBe(true);

    let applied = true;
    await act(async () => {
      applied = api.applySyncedTournaments({ upsert: [], remove: [] }, 'alice');
    });
    expect(applied).toBe(false);

    await act(async () => {
      root.unmount();
    });
  });

  test('NewTournamentPage tolerates a stored list with players: [{}] without throwing or dropping raw storage', async () => {
    const env = installBrowserEnv();
    activeCleanup = env.cleanup;

    const malformedList = {
      id: 'bad-players-new-page',
      name: 'Broken New Page Roster',
      players: [{}],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    env.storage.setItem(PLAYER_LISTS_STORAGE_KEY, JSON.stringify([malformedList]));

    const store = createMemorySyncStore();
    const session = createSessionController({ data: null, isPending: false });

    const root = createRoot(env.container);
    await act(async () => {
      root.render(
        createElement(
          AppRouterContext.Provider,
          { value: fakeRouter() },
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
              createElement(NewTournamentPage)
            )
          )
        )
      );
    });

    const containerNode = env.container as unknown as InspectedNode;
    const select = walkNodes(containerNode, (n) => n.tagName === 'SELECT')[0];
    if (select) {
      await act(async () => {
        const onChange = reactPropsOf(select)?.onChange as
          | ((e: { target: { value: string } }) => void)
          | undefined;
        onChange?.({ target: { value: 'bad-players-new-page' } });
      });
    }

    const rawStored = JSON.parse(env.storage.getItem(PLAYER_LISTS_STORAGE_KEY) ?? '[]') as Array<{
      id?: string;
    }>;
    expect(rawStored.some((entry) => entry.id === 'bad-players-new-page')).toBe(true);

    await act(async () => {
      root.unmount();
    });
  });
});
