import { afterEach, describe, expect, test } from 'bun:test';
import { act, createElement, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { PlayerListManager } from '@/components/player/PlayerListManager';
import { SyncProvider } from '@/components/sync/SyncProvider';
import { TournamentProvider } from '@/contexts/TournamentContext';
import { storageKeyFor } from '@/lib/storage';
import { hashRecord } from '@/lib/sync/hash';
import { createMemorySyncStore } from '@/lib/sync/memory-store';
import { emptySyncMeta, syncMetaKey } from '@/lib/sync/meta';
import { MAX_PLAYER_LIST_PLAYERS } from '@/lib/validators';
import { inProcessApi, playerListData } from './helpers/sync';

interface FakeEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented: boolean;
  propagationStopped: boolean;
  target: FakeNode | null;
  currentTarget: FakeNode | null;
  eventPhase: number;
  preventDefault: () => void;
  stopPropagation: () => void;
  stopImmediatePropagation: () => void;
}

type FakeEventListener = ((event: FakeEvent) => void) | { handleEvent: (event: FakeEvent) => void };

interface FakeNode {
  nodeType: number;
  nodeName: string;
  tagName?: string;
  namespaceURI?: string;
  nodeValue?: string | null;
  ownerDocument?: FakeDocument;
  parentNode: FakeNode | null;
  childNodes: FakeNode[];
  firstChild: FakeNode | null;
  lastChild: FakeNode | null;
  nextSibling: FakeNode | null;
  previousSibling: FakeNode | null;
  style?: Record<string, unknown>;
  attributes?: Map<string, string>;
  id?: string;
  className?: string;
  type?: string;
  value?: string;
  defaultValue?: string;
  textContent: string;
  setAttribute?: (name: string, value: string) => void;
  getAttribute?: (name: string) => string | null;
  removeAttribute?: (name: string) => void;
  hasAttribute?: (name: string) => boolean;
  addEventListener?: (type: string, listener: FakeEventListener, options?: boolean | AddEventListenerOptions) => void;
  removeEventListener?: (type: string, listener: FakeEventListener, options?: boolean | EventListenerOptions) => void;
  dispatchEvent?: (event: FakeEvent) => boolean;
  appendChild?: (child: FakeNode) => FakeNode;
  removeChild?: (child: FakeNode) => FakeNode;
  insertBefore?: (child: FakeNode, before: FakeNode | null) => FakeNode;
  contains?: (other: FakeNode | null) => boolean;
  getBoundingClientRect?: () => {
    top: number;
    left: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
    x: number;
    y: number;
  };
  [key: string]: unknown;
}

interface FakeDocument {
  nodeType: number;
  nodeName: string;
  documentElement: FakeNode;
  body: FakeNode;
  defaultView: FakeWindow;
  visibilityState: 'visible' | 'hidden';
  activeElement: FakeNode | null;
  addEventListener: EventTarget['addEventListener'];
  removeEventListener: EventTarget['removeEventListener'];
  dispatchEvent: EventTarget['dispatchEvent'];
  createElement: (tag: string) => FakeNode;
  createTextNode: (text: string) => FakeNode;
  createComment: (text: string) => FakeNode;
}

interface FakeWindow {
  localStorage: Storage;
  document: FakeDocument;
  HTMLIFrameElement: new () => object;
  HTMLElement: new () => object;
  SVGElement: new () => object;
  Element: new () => object;
  Node: { ELEMENT_NODE: number; TEXT_NODE: number; COMMENT_NODE: number; DOCUMENT_NODE: number };
  getComputedStyle: () => Record<string, string>;
  matchMedia: () => {
    matches: boolean;
    media: string;
    addEventListener: () => void;
    removeEventListener: () => void;
    addListener: () => void;
    removeListener: () => void;
  };
  requestAnimationFrame: (cb: FrameRequestCallback) => number;
  cancelAnimationFrame: (id: number) => void;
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

function syncSiblings(parent: FakeNode) {
  const children = parent.childNodes;
  parent.firstChild = children[0] ?? null;
  parent.lastChild = children[children.length - 1] ?? null;
  for (let i = 0; i < children.length; i++) {
    children[i].parentNode = parent;
    children[i].previousSibling = i > 0 ? children[i - 1] : null;
    children[i].nextSibling = i < children.length - 1 ? children[i + 1] : null;
  }
}

function detach(child: FakeNode) {
  const parent = child.parentNode;
  if (!parent) return;
  const idx = parent.childNodes.indexOf(child);
  if (idx >= 0) {
    parent.childNodes.splice(idx, 1);
    syncSiblings(parent);
  }
  child.parentNode = null;
  child.previousSibling = null;
  child.nextSibling = null;
}

function createFakeEvent(type: string, bubbles = true): FakeEvent {
  const event: FakeEvent = {
    type,
    bubbles,
    cancelable: true,
    defaultPrevented: false,
    propagationStopped: false,
    target: null,
    currentTarget: null,
    eventPhase: 0,
    preventDefault() {
      event.defaultPrevented = true;
    },
    stopPropagation() {
      event.propagationStopped = true;
    },
    stopImmediatePropagation() {
      event.propagationStopped = true;
    },
  };
  return event;
}

function installBrowserEnv() {
  const globals = globalThis as unknown as Record<string, unknown>;
  const savedKeys = [
    'window',
    'document',
    'localStorage',
    'navigator',
    'HTMLElement',
    'SVGElement',
    'Element',
    'Node',
    'getComputedStyle',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'IS_REACT_ACT_ENVIRONMENT',
  ];
  const saved = Object.fromEntries(savedKeys.map((key) => [key, Object.getOwnPropertyDescriptor(globals, key)]));

  const storage = createFakeStorage();
  const winTarget = new EventTarget();
  const docTarget = new EventTarget();

  class FakeElementBase {}
  class FakeHTMLElement extends FakeElementBase {}
  class FakeSVGElement extends FakeElementBase {}

  const makeNode = (nodeType: number, nodeName: string, nodeValue?: string): FakeNode => {
    const node: FakeNode = {
      nodeType,
      nodeName,
      nodeValue: nodeValue ?? null,
      parentNode: null,
      childNodes: [],
      firstChild: null,
      lastChild: null,
      nextSibling: null,
      previousSibling: null,
      get textContent() {
        if (node.nodeType === 3) return node.nodeValue ?? '';
        return node.childNodes.map((child) => child.textContent).join('');
      },
      set textContent(next: string) {
        if (node.nodeType === 3) {
          node.nodeValue = next;
          return;
        }
        for (const child of [...node.childNodes]) detach(child);
        if (next) {
          const text = makeNode(3, '#text', next);
          text.ownerDocument = node.ownerDocument;
          node.childNodes.push(text);
          syncSiblings(node);
        }
      },
    };
    return node;
  };

  const makeElement = (tag: string): FakeNode => {
    const attrs = new Map<string, string>();
    const bubbleListeners = new Map<string, Set<FakeEventListener>>();
    const captureListeners = new Map<string, Set<FakeEventListener>>();

    const listenerMapFor = (options?: boolean | AddEventListenerOptions) => {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
      return capture ? captureListeners : bubbleListeners;
    };

    const styleStore: Record<string, string> = {};
    const style = new Proxy(
      {
        setProperty(prop: string, value: string) {
          styleStore[prop] = value;
        },
        removeProperty(prop: string) {
          delete styleStore[prop];
        },
        getPropertyValue(prop: string) {
          return styleStore[prop] ?? '';
        },
      } as Record<string, unknown>,
      {
        get(target, prop: string) {
          if (prop in target) return target[prop];
          return styleStore[prop] ?? '';
        },
        set(target, prop: string, value: unknown) {
          if (prop in target) target[prop] = value;
          else styleStore[prop] = String(value ?? '');
          return true;
        },
      }
    );

    const invoke = (map: Map<string, Set<FakeEventListener>>, event: FakeEvent) => {
      const listeners = map.get(event.type);
      if (!listeners) return;
      for (const listener of [...listeners]) {
        if (typeof listener === 'function') listener(event);
        else listener.handleEvent(event);
      }
    };

    const node: FakeNode = {
      nodeType: 1,
      nodeName: tag.toUpperCase(),
      tagName: tag.toUpperCase(),
      nodeValue: null,
      parentNode: null,
      childNodes: [],
      firstChild: null,
      lastChild: null,
      nextSibling: null,
      previousSibling: null,
      namespaceURI: 'http://www.w3.org/1999/xhtml',
      attributes: attrs,
      style,
      value: '',
      defaultValue: '',
      get textContent() {
        return node.childNodes.map((child) => child.textContent).join('');
      },
      set textContent(next: string) {
        for (const child of [...node.childNodes]) detach(child);
        if (next) {
          const text = makeNode(3, '#text', next);
          text.ownerDocument = node.ownerDocument;
          node.childNodes.push(text);
          syncSiblings(node);
        }
      },
      get id() {
        return attrs.get('id') ?? '';
      },
      set id(val: string) {
        attrs.set('id', val);
      },
      get className() {
        return attrs.get('class') ?? '';
      },
      set className(val: string) {
        attrs.set('class', val);
      },
      setAttribute(name: string, value: string) {
        attrs.set(name, String(value));
      },
      getAttribute(name: string) {
        return attrs.get(name) ?? null;
      },
      removeAttribute(name: string) {
        attrs.delete(name);
      },
      hasAttribute(name: string) {
        return attrs.has(name);
      },
      addEventListener(type: string, listener: FakeEventListener, options?: boolean | AddEventListenerOptions) {
        const map = listenerMapFor(options);
        let set = map.get(type);
        if (!set) {
          set = new Set();
          map.set(type, set);
        }
        set.add(listener);
      },
      removeEventListener(type: string, listener: FakeEventListener, options?: boolean | EventListenerOptions) {
        listenerMapFor(options).get(type)?.delete(listener);
      },
      dispatchEvent(event: FakeEvent) {
        const path: FakeNode[] = [];
        let cursor: FakeNode | null = node;
        while (cursor) {
          path.push(cursor);
          cursor = cursor.parentNode;
        }
        event.target = node;
        // Capture phase (top-down)
        event.eventPhase = 1;
        for (let i = path.length - 1; i >= 0; i--) {
          if (event.propagationStopped) break;
          event.currentTarget = path[i];
          const entry = path[i] as FakeNode & { _capture?: Map<string, Set<FakeEventListener>> };
          if (entry._capture) invoke(entry._capture, event);
        }
        // Bubble phase (bottom-up)
        event.eventPhase = 3;
        for (let i = 0; i < path.length; i++) {
          if (event.propagationStopped) break;
          if (i > 0 && !event.bubbles) break;
          event.currentTarget = path[i];
          const entry = path[i] as FakeNode & { _bubble?: Map<string, Set<FakeEventListener>> };
          if (entry._bubble) invoke(entry._bubble, event);
        }
        return !event.defaultPrevented;
      },
      appendChild(child: FakeNode) {
        detach(child);
        node.childNodes.push(child);
        syncSiblings(node);
        return child;
      },
      removeChild(child: FakeNode) {
        const idx = node.childNodes.indexOf(child);
        if (idx >= 0) {
          node.childNodes.splice(idx, 1);
          syncSiblings(node);
          child.parentNode = null;
          child.previousSibling = null;
          child.nextSibling = null;
        }
        return child;
      },
      insertBefore(child: FakeNode, before: FakeNode | null) {
        detach(child);
        const idx = before ? node.childNodes.indexOf(before) : -1;
        if (idx >= 0) node.childNodes.splice(idx, 0, child);
        else node.childNodes.push(child);
        syncSiblings(node);
        return child;
      },
      contains(other: FakeNode | null) {
        let cursor = other;
        while (cursor) {
          if (cursor === node) return true;
          cursor = cursor.parentNode;
        }
        return false;
      },
      getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 }),
      _bubble: bubbleListeners,
      _capture: captureListeners,
    };
    return node;
  };

  const rootElement = makeElement('html');
  const body = makeElement('body');
  const container = makeElement('div');
  rootElement.appendChild!(body);
  body.appendChild!(container);

  const rafTimers = new Set<ReturnType<typeof setTimeout>>();
  const win: FakeWindow = {
    localStorage: storage,
    document: null as unknown as FakeDocument,
    HTMLIFrameElement: class FakeIFrame {},
    HTMLElement: FakeHTMLElement,
    SVGElement: FakeSVGElement,
    Element: FakeElementBase,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3, COMMENT_NODE: 8, DOCUMENT_NODE: 9 },
    getComputedStyle: () => ({}),
    matchMedia: () => ({
      matches: false,
      media: '',
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
    }),
    requestAnimationFrame: (cb) => {
      const id = setTimeout(() => {
        rafTimers.delete(id);
        cb(Date.now());
      }, 0);
      rafTimers.add(id);
      return Number(id);
    },
    cancelAnimationFrame: (id) => {
      for (const timer of rafTimers) {
        if (Number(timer) === id) {
          clearTimeout(timer);
          rafTimers.delete(timer);
          break;
        }
      }
    },
    addEventListener: winTarget.addEventListener.bind(winTarget),
    removeEventListener: winTarget.removeEventListener.bind(winTarget),
    dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
  };

  const doc: FakeDocument = {
    nodeType: 9,
    nodeName: '#document',
    documentElement: rootElement,
    body,
    defaultView: win,
    visibilityState: 'visible',
    activeElement: null,
    addEventListener: docTarget.addEventListener.bind(docTarget),
    removeEventListener: docTarget.removeEventListener.bind(docTarget),
    dispatchEvent: docTarget.dispatchEvent.bind(docTarget),
    createElement: (tag: string) => {
      const element = makeElement(tag);
      element.ownerDocument = doc;
      return element;
    },
    createTextNode: (text: string) => {
      const node = makeNode(3, '#text', text);
      node.ownerDocument = doc;
      return node;
    },
    createComment: (text: string) => {
      const node = makeNode(8, '#comment', text);
      node.ownerDocument = doc;
      return node;
    },
  };
  win.document = doc;
  rootElement.ownerDocument = doc;
  body.ownerDocument = doc;
  container.ownerDocument = doc;

  globals.IS_REACT_ACT_ENVIRONMENT = true;
  globals.window = win;
  globals.document = doc;
  globals.localStorage = storage;
  globals.HTMLElement = FakeHTMLElement;
  globals.SVGElement = FakeSVGElement;
  globals.Element = FakeElementBase;
  globals.Node = win.Node;
  globals.getComputedStyle = win.getComputedStyle;
  globals.requestAnimationFrame = win.requestAnimationFrame;
  globals.cancelAnimationFrame = win.cancelAnimationFrame;
  Object.defineProperty(globals, 'navigator', {
    value: { onLine: true },
    configurable: true,
    writable: true,
  });

  const cleanup = () => {
    for (const timer of rafTimers) clearTimeout(timer);
    rafTimers.clear();
    for (const [key, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globals, key, descriptor);
      else delete globals[key];
    }
  };

  return { container, storage, cleanup };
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

function walkElements(root: FakeNode, out: FakeNode[] = []): FakeNode[] {
  if (root.nodeType === 1) out.push(root);
  for (const child of root.childNodes) walkElements(child, out);
  return out;
}

function findById(root: FakeNode, id: string): FakeNode | undefined {
  return walkElements(root).find((el) => el.id === id);
}

function findButton(root: FakeNode, textIncludes: string): FakeNode {
  const match = walkElements(root).find(
    (el) => el.tagName === 'BUTTON' && el.textContent.includes(textIncludes)
  );
  if (!match) {
    const available = walkElements(root)
      .filter((el) => el.tagName === 'BUTTON')
      .map((el) => el.textContent.trim());
    throw new Error(`Button containing "${textIncludes}" not found. Available: ${JSON.stringify(available)}`);
  }
  return match;
}

function findPlayerNames(root: FakeNode): string[] {
  return walkElements(root)
    .filter((el) => el.getAttribute?.('data-testid') === 'player-name')
    .map((el) => el.textContent.trim());
}

function clickElement(el: FakeNode) {
  el.dispatchEvent!(createFakeEvent('click', true));
}

let activeCleanup: (() => void) | null = null;

afterEach(() => {
  activeCleanup?.();
  activeCleanup = null;
});

describe('PlayerListManager session scope isolation', () => {
  test('signing out while editing a list clears the editor and prevents saving into guest storage', async () => {
    const env = installBrowserEnv();
    activeCleanup = env.cleanup;

    const aliceList = playerListData('alice-list-1', 'Alice Private Roster');
    const store = createMemorySyncStore();
    await store.insert('player-lists', 'alice', {
      id: aliceList.id,
      name: aliceList.name,
      data: aliceList,
    });
    env.storage.setItem(storageKeyFor('player-lists', 'alice'), JSON.stringify([aliceList]));

    const session = createSessionController({
      data: { user: { id: 'alice' } },
      isPending: false,
    });

    const root = createRoot(env.container as unknown as Element);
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
            createElement(PlayerListManager)
          )
        )
      );
    });

    // Open Alice's list and enter edit mode
    await act(async () => {
      clickElement(findButton(env.container, 'Alice Private Roster'));
    });
    await act(async () => {
      clickElement(findButton(env.container, 'Edit'));
    });

    expect(findById(env.container, 'edit-list-title')?.textContent).toBe('Edit List');
    expect(findById(env.container, 'player-list-name')?.value).toBe('Alice Private Roster');
    expect(findPlayerNames(env.container)).toEqual(['Ann', 'Bob']);

    // Sign out while the list is open in the editor
    await act(async () => {
      session.setSession({ data: null, isPending: false });
    });

    expect(findById(env.container, 'edit-list-title')?.textContent).toBe('Create New List');
    expect(findById(env.container, 'player-list-name')?.value).toBe('');
    expect(findPlayerNames(env.container)).toEqual([]);

    // Attempting to save cannot write Alice's previous list into guest storage
    await act(async () => {
      clickElement(findButton(env.container, 'Save List'));
    });

    expect(env.storage.getItem(storageKeyFor('player-lists', null))).toBeNull();
    const aliceStored = JSON.parse(
      env.storage.getItem(storageKeyFor('player-lists', 'alice')) ?? '[]'
    ) as { id: string; name: string }[];
    expect(aliceStored.map((item) => ({ id: item.id, name: item.name }))).toEqual([
      { id: 'alice-list-1', name: 'Alice Private Roster' },
    ]);

    await act(async () => {
      root.unmount();
    });
  });

  test('switching accounts while editing a list clears the editor and prevents saving into the new account', async () => {
    const env = installBrowserEnv();
    activeCleanup = env.cleanup;

    const aliceList = playerListData('alice-list-1', 'Alice Private Roster');
    const bobList = playerListData('bob-list-1', 'Bob League');
    const store = createMemorySyncStore();
    await store.insert('player-lists', 'alice', {
      id: aliceList.id,
      name: aliceList.name,
      data: aliceList,
    });
    await store.insert('player-lists', 'bob', {
      id: bobList.id,
      name: bobList.name,
      data: bobList,
    });
    env.storage.setItem(storageKeyFor('player-lists', 'alice'), JSON.stringify([aliceList]));
    env.storage.setItem(storageKeyFor('player-lists', 'bob'), JSON.stringify([bobList]));

    const session = createSessionController({
      data: { user: { id: 'alice' } },
      isPending: false,
    });

    const root = createRoot(env.container as unknown as Element);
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
            createElement(PlayerListManager)
          )
        )
      );
    });

    // Open Alice's list and enter edit mode
    await act(async () => {
      clickElement(findButton(env.container, 'Alice Private Roster'));
    });
    await act(async () => {
      clickElement(findButton(env.container, 'Edit'));
    });

    expect(findById(env.container, 'edit-list-title')?.textContent).toBe('Edit List');
    expect(findById(env.container, 'player-list-name')?.value).toBe('Alice Private Roster');
    expect(findPlayerNames(env.container)).toEqual(['Ann', 'Bob']);

    // Switch session directly to Bob while Alice's list is open for editing
    await act(async () => {
      session.setSession({ data: { user: { id: 'bob' } }, isPending: false });
    });

    expect(findById(env.container, 'edit-list-title')?.textContent).toBe('Create New List');
    expect(findById(env.container, 'player-list-name')?.value).toBe('');
    expect(findPlayerNames(env.container)).toEqual([]);
    expect(findButton(env.container, 'Bob League').textContent).toContain('Bob League');

    // Attempting to save cannot write Alice's previous list into Bob's storage
    await act(async () => {
      clickElement(findButton(env.container, 'Save List'));
    });

    const bobStored = JSON.parse(
      env.storage.getItem(storageKeyFor('player-lists', 'bob')) ?? '[]'
    ) as { id: string; name: string }[];
    expect(bobStored.map((item) => ({ id: item.id, name: item.name }))).toEqual([
      { id: 'bob-list-1', name: 'Bob League' },
    ]);
    expect(env.storage.getItem(storageKeyFor('player-lists', null))).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  test('blocks saving an oversized player list with a visible alert and keeps sync from overwriting it', async () => {
    const env = installBrowserEnv();
    activeCleanup = env.cleanup;

    const serverList = {
      ...playerListData('alice-big', 'Big Roster'),
      players: Array.from({ length: MAX_PLAYER_LIST_PLAYERS }, (_, i) => ({ name: `Player ${i + 1}` })),
    };
    const oversizedLocal = {
      ...serverList,
      name: 'Big Roster Local Copy',
      players: [...serverList.players, { name: 'Player 1025' }],
    };

    const store = createMemorySyncStore();
    const row = await store.insert('player-lists', 'alice', {
      id: serverList.id,
      name: serverList.name,
      data: serverList,
    });
    const meta = emptySyncMeta();
    meta.importChoice = 'declined';
    meta.collections['player-lists'].tracked[serverList.id] = {
      version: row!.version,
      createdAt: row!.createdAt,
      hash: hashRecord(serverList),
    };
    env.storage.setItem(syncMetaKey('alice'), JSON.stringify(meta));
    env.storage.setItem(storageKeyFor('player-lists', 'alice'), JSON.stringify([oversizedLocal]));

    const session = createSessionController({
      data: { user: { id: 'alice' } },
      isPending: false,
    });

    const root = createRoot(env.container as unknown as Element);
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
            createElement(PlayerListManager)
          )
        )
      );
    });

    // Wait for initial sync pass to finish
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    // Sync must leave the oversized local copy untouched instead of pulling the older server list over it
    const storedAfterSync = JSON.parse(
      env.storage.getItem(storageKeyFor('player-lists', 'alice')) ?? '[]'
    ) as { id: string; name: string; players: { name: string }[] }[];
    expect(storedAfterSync).toHaveLength(1);
    expect(storedAfterSync[0].name).toBe('Big Roster Local Copy');
    expect(storedAfterSync[0].players).toHaveLength(MAX_PLAYER_LIST_PLAYERS + 1);
    expect((await store.get('player-lists', 'alice', serverList.id))?.version).toBe(1);

    // Opening the oversized list in edit mode shows a visible alert and blocks saving
    await act(async () => {
      clickElement(findButton(env.container, 'Big Roster Local Copy'));
    });
    await act(async () => {
      clickElement(findButton(env.container, 'Edit'));
    });

    const findAlert = () =>
      walkElements(env.container).find((el) => el.getAttribute?.('role') === 'alert');
    expect(findAlert()?.textContent).toContain(`${MAX_PLAYER_LIST_PLAYERS}`);

    await act(async () => {
      clickElement(findButton(env.container, 'Update List'));
    });
    // Still editing and refused to overwrite storage with an oversized list
    expect(findById(env.container, 'edit-list-title')?.textContent).toBe('Edit List');
    expect(findAlert()?.textContent).toContain(`${MAX_PLAYER_LIST_PLAYERS}`);

    // Removing one player brings the list back to MAX_PLAYER_LIST_PLAYERS and allows saving
    const removeButton = walkElements(env.container).find(
      (el) => el.tagName === 'BUTTON' && el.getAttribute?.('data-testid') === 'remove-player'
    );
    expect(removeButton).toBeDefined();
    await act(async () => {
      clickElement(removeButton!);
    });
    expect(findAlert()).toBeUndefined();

    await act(async () => {
      clickElement(findButton(env.container, 'Update List'));
    });
    expect(findById(env.container, 'edit-list-title')?.textContent).toBe('View List');

    const storedAfterTrim = JSON.parse(
      env.storage.getItem(storageKeyFor('player-lists', 'alice')) ?? '[]'
    ) as { id: string; name: string; players: { name: string }[] }[];
    expect(storedAfterTrim[0].players).toHaveLength(MAX_PLAYER_LIST_PLAYERS);

    await act(async () => {
      root.unmount();
    });
  });

  test('stored list with malformed player objects (players: [{}]) never throws when selected or edited and stays preserved in storage', async () => {
    const env = installBrowserEnv();
    activeCleanup = env.cleanup;

    const malformedList = {
      id: 'bad-players-list',
      name: 'Malformed Players Roster',
      players: [{}],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const validList = playerListData('good-list', 'Healthy Roster');
    env.storage.setItem(storageKeyFor('player-lists', null), JSON.stringify([malformedList, validList]));

    const session = createSessionController({ data: null, isPending: false });
    const root = createRoot(env.container as unknown as Element);

    await act(async () => {
      root.render(
        createElement(
          TournamentProvider,
          { useSession: session.useSession },
          createElement(
            SyncProvider,
            { useSession: session.useSession },
            createElement(PlayerListManager)
          )
        )
      );
    });

    // Malformed player-object entries are filtered out as unreadable so they never reach loadEditor;
    // saving another list must still preserve the malformed raw entry untouched in storage.
    const malformedButton = walkElements(env.container).find(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('Malformed Players Roster')
    );
    expect(malformedButton).toBeUndefined();

    // Editing and updating the healthy list must preserve the malformed raw entry in storage
    await act(async () => {
      clickElement(findButton(env.container, 'Healthy Roster'));
    });
    await act(async () => {
      clickElement(findButton(env.container, 'Edit'));
    });
    await act(async () => {
      clickElement(findButton(env.container, 'Update List'));
    });

    const rawStored = JSON.parse(env.storage.getItem(storageKeyFor('player-lists', null)) ?? '[]') as Array<{
      id?: string;
    }>;
    expect(rawStored.some((entry) => entry.id === 'bad-players-list')).toBe(true);
    expect(rawStored.some((entry) => entry.id === 'good-list')).toBe(true);

    await act(async () => {
      root.unmount();
    });
  });
});
