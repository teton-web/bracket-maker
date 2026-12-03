import { isSharePath } from '@/lib/share/privacy';

const GUARDED_HISTORY_METHOD = Symbol('leetlytics-share-guard');

export type HistoryStateMethod = (data: unknown, unused: string, url?: string | URL | null) => void;
type GuardedHistoryMethod = HistoryStateMethod & { [GUARDED_HISTORY_METHOD]?: true };

export interface ShareGuardLocation {
  readonly href: string;
  readonly origin: string;
  readonly pathname: string;
  assign(url: string): void;
  replace(url: string): void;
}

export interface ShareGuardHistory {
  pushState: HistoryStateMethod;
  replaceState: HistoryStateMethod;
}

export interface ShareGuardRemovableNode {
  remove(): void;
}

export interface ShareGuardAnchor {
  readonly href: string;
  readonly target: string;
  hasAttribute(name: string): boolean;
}

export interface ShareGuardClickEvent {
  readonly defaultPrevented: boolean;
  readonly button: number;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly target: unknown;
  preventDefault(): void;
  stopImmediatePropagation(): void;
}

export interface ShareGuardPopStateEvent {
  stopImmediatePropagation(): void;
}

export interface ShareGuardPageShowEvent {
  readonly persisted: boolean;
}

export interface ShareGuardDocument {
  querySelectorAll(selector: string): Iterable<ShareGuardRemovableNode>;
  addEventListener(
    type: 'click',
    listener: (event: ShareGuardClickEvent) => void,
    options?: boolean | AddEventListenerOptions
  ): void;
  removeEventListener(
    type: 'click',
    listener: (event: ShareGuardClickEvent) => void,
    options?: boolean | EventListenerOptions
  ): void;
}

export interface ShareGuardWindow {
  readonly location: ShareGuardLocation;
  readonly history: ShareGuardHistory;
  addEventListener(
    type: 'popstate',
    listener: (event: ShareGuardPopStateEvent) => void,
    options?: boolean | AddEventListenerOptions
  ): void;
  addEventListener(
    type: 'pageshow',
    listener: (event: ShareGuardPageShowEvent) => void,
    options?: boolean | AddEventListenerOptions
  ): void;
  removeEventListener(
    type: 'popstate',
    listener: (event: ShareGuardPopStateEvent) => void,
    options?: boolean | EventListenerOptions
  ): void;
  removeEventListener(
    type: 'pageshow',
    listener: (event: ShareGuardPageShowEvent) => void,
    options?: boolean | EventListenerOptions
  ): void;
}

export interface LeetLyticsShareGuardOptions {
  win: ShareGuardWindow;
  doc: ShareGuardDocument;
  scriptId: string;
  scriptSrc: string;
  /**
   * Unpatched `History.prototype.replaceState` captured before third-party scripts
   * run, used to scrub a share path from `window.location` before unloading so
   * `pagehide`/`visibilitychange` beacons cannot read the share slug.
   */
  nativeReplaceState?: HistoryStateMethod;
}

export interface LeetLyticsShareGuard {
  markInjected(): void;
  isActive(): boolean;
  ensureHistoryGuard(): void;
  enforceForPathname(pathname: string | null | undefined): boolean;
  dispose(): void;
}

/**
 * Resolve a navigation URL against the current location and return its absolute
 * href if and only if it targets a same-origin share route (`/t` or `/t/*`).
 */
export function resolveSameOriginShareUrl(
  url: string | URL | null | undefined,
  location: Pick<ShareGuardLocation, 'href' | 'origin'>
): string | null {
  if (url == null || url === '') return null;
  try {
    const resolved = new URL(String(url), location.href);
    if (resolved.origin !== location.origin) return null;
    if (!isSharePath(resolved.pathname)) return null;
    return resolved.href;
  } catch {
    return null;
  }
}

function findAnchorTarget(target: unknown): ShareGuardAnchor | null {
  if (!target || typeof target !== 'object') return null;
  const node = target as {
    closest?: (selector: string) => unknown;
    parentElement?: { closest?: (selector: string) => unknown } | null;
  };
  const el =
    typeof node.closest === 'function'
      ? node.closest('a[href]')
      : typeof node.parentElement?.closest === 'function'
        ? node.parentElement.closest('a[href]')
        : null;
  if (!el || typeof el !== 'object') return null;
  const candidate = el as Partial<ShareGuardAnchor>;
  if (typeof candidate.href !== 'string' || typeof candidate.hasAttribute !== 'function') {
    return null;
  }
  return candidate as ShareGuardAnchor;
}

function buildLeetLyticsSelector(scriptId: string, scriptSrc: string): string {
  return [
    `script#${scriptId}`,
    `script[src="${scriptSrc}"]`,
    'script[data-workspace-key]',
    `link[href="${scriptSrc}"]`,
  ].join(', ');
}

/**
 * Enforces a hard document-navigation boundary when leaving a tracked page (where
 * LeetLytics was injected) for a share route (`/t` or `/t/*`).
 *
 * Intercepts same-origin share navigations before LeetLytics's history/popstate
 * hooks can observe the share slug, removes LeetLytics DOM nodes, scrubs any
 * share path from `window.location` before unload, and forces a clean document
 * load so the share route renders without the script or its workspace key.
 */
export function createLeetLyticsShareGuard(options: LeetLyticsShareGuardOptions): LeetLyticsShareGuard {
  const { win, doc, scriptId, scriptSrc } = options;
  const nativeReplaceState =
    options.nativeReplaceState ??
    (typeof History !== 'undefined' ? History.prototype.replaceState : undefined);
  const selector = buildLeetLyticsSelector(scriptId, scriptSrc);

  let injected = false;
  let navigatingToShare = false;
  const wrappedHistoryEntries: Array<{
    method: 'pushState' | 'replaceState';
    wrapper: GuardedHistoryMethod;
    previous: HistoryStateMethod;
  }> = [];

  function isActive(): boolean {
    if (injected) return true;
    for (const node of doc.querySelectorAll(selector)) {
      if (node) {
        injected = true;
        return true;
      }
    }
    return false;
  }

  function removeNodes(): void {
    for (const node of Array.from(doc.querySelectorAll(selector))) {
      node.remove();
    }
  }

  function forceDocumentNavigation(targetHref: string, mode: 'assign' | 'replace'): void {
    if (navigatingToShare) return;
    navigatingToShare = true;
    removeNodes();

    if (isSharePath(win.location.pathname) && nativeReplaceState) {
      try {
        nativeReplaceState.call(win.history, null, '', '/');
      } catch {
        // Proceed with the full document navigation even if replaceState fails.
      }
    }

    if (mode === 'assign') {
      win.location.assign(targetHref);
    } else {
      win.location.replace(targetHref);
    }
  }

  function wrapHistoryMethod(method: 'pushState' | 'replaceState'): void {
    const current = win.history[method] as GuardedHistoryMethod | undefined;
    if (typeof current !== 'function' || current[GUARDED_HISTORY_METHOD]) {
      return;
    }

    const mode = method === 'pushState' ? 'assign' : 'replace';
    const wrapper: GuardedHistoryMethod = function guardedHistoryState(
      this: unknown,
      ...args: Parameters<HistoryStateMethod>
    ) {
      if (navigatingToShare) {
        return;
      }
      if (isActive()) {
        const targetHref = resolveSameOriginShareUrl(args[2], win.location);
        if (targetHref) {
          forceDocumentNavigation(targetHref, mode);
          return;
        }
      }
      return current.apply(this, args);
    };
    wrapper[GUARDED_HISTORY_METHOD] = true;
    win.history[method] = wrapper;
    wrappedHistoryEntries.push({ method, wrapper, previous: current });
  }

  function ensureHistoryGuard(): void {
    wrapHistoryMethod('pushState');
    wrapHistoryMethod('replaceState');
  }

  const onPopState = (event: ShareGuardPopStateEvent) => {
    if (navigatingToShare) {
      event.stopImmediatePropagation();
      return;
    }
    if (!isActive() || !isSharePath(win.location.pathname)) return;
    event.stopImmediatePropagation();
    forceDocumentNavigation(win.location.href, 'replace');
  };

  const onPageShow = (event: ShareGuardPageShowEvent) => {
    if (!event.persisted) return;
    navigatingToShare = false;
    ensureHistoryGuard();
  };

  const onClick = (event: ShareGuardClickEvent) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    if (!isActive()) return;
    const anchor = findAnchorTarget(event.target);
    if (!anchor) return;
    if ((anchor.target && anchor.target !== '_self') || anchor.hasAttribute('download')) {
      return;
    }
    const targetHref = resolveSameOriginShareUrl(anchor.href, win.location);
    if (!targetHref) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    forceDocumentNavigation(targetHref, 'assign');
  };

  win.addEventListener('popstate', onPopState, true);
  win.addEventListener('pageshow', onPageShow, true);
  doc.addEventListener('click', onClick, true);

  function enforceForPathname(pathname: string | null | undefined): boolean {
    if (navigatingToShare || !isActive()) return false;
    const shareLocation = isSharePath(win.location.pathname);
    const sharePathname = isSharePath(pathname);
    if (!shareLocation && !sharePathname) return false;
    const targetHref = shareLocation
      ? win.location.href
      : resolveSameOriginShareUrl(pathname, win.location) ?? win.location.href;
    forceDocumentNavigation(targetHref, 'replace');
    return true;
  }

  function dispose(): void {
    win.removeEventListener('popstate', onPopState, true);
    win.removeEventListener('pageshow', onPageShow, true);
    doc.removeEventListener('click', onClick, true);
    while (wrappedHistoryEntries.length > 0) {
      const entry = wrappedHistoryEntries.pop()!;
      if (win.history[entry.method] === entry.wrapper) {
        win.history[entry.method] = entry.previous;
      }
    }
  }

  return {
    markInjected() {
      injected = true;
    },
    isActive,
    ensureHistoryGuard,
    enforceForPathname,
    dispose,
  };
}
