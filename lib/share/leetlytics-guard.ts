import { isAnalyticsExcludedPath, isSharePath } from '@/lib/share/privacy';

const GUARDED_HISTORY_METHOD = Symbol('leetlytics-share-guard');

/**
 * Fallback delay before releasing the in-flight share-navigation latch if the
 * tracked document never unloads (`pagehide` never fires) — e.g. 204 No
 * Content, downloads, ERR_ABORTED, or Escape/Stop in browsers without the
 * Navigation API.
 */
export const DEFAULT_NAVIGATION_RECOVERY_MS = 250;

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

export interface ShareGuardPageHideEvent {
  readonly persisted: boolean;
}

export interface ShareGuardAbortSignal {
  readonly aborted: boolean;
  addEventListener(
    type: 'abort',
    listener: () => void,
    options?: boolean | AddEventListenerOptions
  ): void;
  removeEventListener(
    type: 'abort',
    listener: () => void,
    options?: boolean | EventListenerOptions
  ): void;
}

export interface ShareGuardNavigateEvent {
  readonly defaultPrevented?: boolean;
  readonly signal?: ShareGuardAbortSignal;
}

export interface ShareGuardNavigation {
  addEventListener(
    type: 'navigate',
    listener: (event: ShareGuardNavigateEvent) => void,
    options?: boolean | AddEventListenerOptions
  ): void;
  addEventListener(
    type: 'navigateerror',
    listener: () => void,
    options?: boolean | AddEventListenerOptions
  ): void;
  removeEventListener(
    type: 'navigate',
    listener: (event: ShareGuardNavigateEvent) => void,
    options?: boolean | EventListenerOptions
  ): void;
  removeEventListener(
    type: 'navigateerror',
    listener: () => void,
    options?: boolean | EventListenerOptions
  ): void;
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
  readonly navigation?: ShareGuardNavigation;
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
  addEventListener(
    type: 'pagehide',
    listener: (event: ShareGuardPageHideEvent) => void,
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
  removeEventListener(
    type: 'pagehide',
    listener: (event: ShareGuardPageHideEvent) => void,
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
  /**
   * Predicate identifying routes that require a clean document without analytics.
   * Defaults to `isAnalyticsExcludedPath` (`/t/*`, `/auth/*`, `/account/*`).
   */
  isExcludedPath?: (pathname: string | null | undefined) => boolean;
  /**
   * Milliseconds after forcing an excluded document navigation to release the latch
   * if the current document remains mounted without firing `pagehide`.
   */
  navigationRecoveryMs?: number;
  setTimeout?: (callback: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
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
 * href if and only if it targets a same-origin route excluded from analytics.
 */
export function resolveSameOriginExcludedUrl(
  url: string | URL | null | undefined,
  location: Pick<ShareGuardLocation, 'href' | 'origin'>,
  isExcludedPath: (pathname: string | null | undefined) => boolean = isAnalyticsExcludedPath
): string | null {
  if (url == null || url === '') return null;
  try {
    const resolved = new URL(String(url), location.href);
    if (resolved.origin !== location.origin) return null;
    if (!isExcludedPath(resolved.pathname)) return null;
    return resolved.href;
  } catch {
    return null;
  }
}

/**
 * Resolve a navigation URL against the current location and return its absolute
 * href if and only if it targets a same-origin share route (`/t` or `/t/*`).
 */
export function resolveSameOriginShareUrl(
  url: string | URL | null | undefined,
  location: Pick<ShareGuardLocation, 'href' | 'origin'>
): string | null {
  return resolveSameOriginExcludedUrl(url, location, isSharePath);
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
  const isExcludedPath = options.isExcludedPath ?? isAnalyticsExcludedPath;
  const nativeReplaceState =
    options.nativeReplaceState ??
    (typeof History !== 'undefined' ? History.prototype.replaceState : undefined);
  const recoveryMs =
    typeof options.navigationRecoveryMs === 'number' &&
    Number.isFinite(options.navigationRecoveryMs) &&
    options.navigationRecoveryMs >= 0
      ? options.navigationRecoveryMs
      : DEFAULT_NAVIGATION_RECOVERY_MS;
  const scheduleTimeout: (callback: () => void, ms: number) => unknown =
    options.setTimeout ?? ((callback, ms) => globalThis.setTimeout(callback, ms));
  const cancelTimeout: (handle: unknown) => void =
    options.clearTimeout ??
    ((handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));
  const navigation =
    win.navigation &&
    typeof win.navigation.addEventListener === 'function' &&
    typeof win.navigation.removeEventListener === 'function'
      ? win.navigation
      : null;
  const selector = buildLeetLyticsSelector(scriptId, scriptSrc);

  let injected = false;
  let navigatingToShare = false;
  let disposed = false;
  let capturingNavigation = false;
  let capturedNavigateEvent: ShareGuardNavigateEvent | null = null;
  let pageHiddenForNavigation = false;
  let recoveryTimer: unknown = null;
  let hasRecoveryTimer = false;
  let activeAbortSignal: ShareGuardAbortSignal | null = null;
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

  function clearRecoveryTimer(): void {
    if (!hasRecoveryTimer) return;
    const handle = recoveryTimer;
    hasRecoveryTimer = false;
    recoveryTimer = null;
    cancelTimeout(handle);
  }

  function onNavigationAbort(): void {
    if (capturingNavigation) return;
    resetNavigationLatch();
  }

  function detachAbortSignal(): void {
    if (!activeAbortSignal) return;
    activeAbortSignal.removeEventListener('abort', onNavigationAbort);
    activeAbortSignal = null;
  }

  function clearPendingRecovery(): void {
    clearRecoveryTimer();
    detachAbortSignal();
  }

  function resetNavigationLatch(): void {
    clearPendingRecovery();
    if (disposed || !navigatingToShare) return;
    navigatingToShare = false;
    ensureHistoryGuard();
  }

  function scheduleNavigationRecovery(): void {
    if (disposed || !navigatingToShare || pageHiddenForNavigation) return;
    clearRecoveryTimer();
    hasRecoveryTimer = true;
    recoveryTimer = scheduleTimeout(() => {
      hasRecoveryTimer = false;
      recoveryTimer = null;
      resetNavigationLatch();
    }, recoveryMs);
  }

  function consumeCapturedNavigationAborted(): boolean {
    const event = capturedNavigateEvent;
    capturedNavigateEvent = null;
    return Boolean(event?.defaultPrevented || activeAbortSignal?.aborted);
  }

  function forceDocumentNavigation(targetHref: string, mode: 'assign' | 'replace'): void {
    if (navigatingToShare || disposed) return;
    navigatingToShare = true;
    pageHiddenForNavigation = false;
    clearPendingRecovery();
    removeNodes();

    if (isExcludedPath(win.location.pathname) && nativeReplaceState) {
      try {
        nativeReplaceState.call(win.history, null, '', '/');
      } catch {
        // Proceed with the full document navigation even if replaceState fails.
      }
    }

    let abortedDuringStart = false;
    capturingNavigation = true;
    capturedNavigateEvent = null;
    try {
      if (mode === 'assign') {
        win.location.assign(targetHref);
      } else {
        win.location.replace(targetHref);
      }
    } catch (error) {
      resetNavigationLatch();
      throw error;
    } finally {
      capturingNavigation = false;
      abortedDuringStart = consumeCapturedNavigationAborted();
    }

    if (!navigatingToShare || abortedDuringStart) {
      clearPendingRecovery();
      navigatingToShare = false;
      if (!disposed) {
        ensureHistoryGuard();
      }
      return;
    }

    scheduleNavigationRecovery();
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
        const targetHref = resolveSameOriginExcludedUrl(args[2], win.location, isExcludedPath);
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
    if (disposed) return;
    wrapHistoryMethod('pushState');
    wrapHistoryMethod('replaceState');
  }

  const onPopState = (event: ShareGuardPopStateEvent) => {
    if (navigatingToShare) {
      event.stopImmediatePropagation();
      return;
    }
    if (!isActive() || !isExcludedPath(win.location.pathname)) return;
    event.stopImmediatePropagation();
    forceDocumentNavigation(win.location.href, 'replace');
  };

  const onPageHide = () => {
    pageHiddenForNavigation = true;
    clearPendingRecovery();
  };

  const onPageShow = (event: ShareGuardPageShowEvent) => {
    if (!event.persisted) return;
    pageHiddenForNavigation = false;
    clearPendingRecovery();
    navigatingToShare = false;
    ensureHistoryGuard();
  };

  const onNavigate = (event: ShareGuardNavigateEvent) => {
    if (!capturingNavigation) return;
    capturedNavigateEvent = event;
    const signal = event.signal;
    if (!signal || typeof signal.addEventListener !== 'function') return;
    if (signal.aborted) {
      navigatingToShare = false;
      return;
    }
    detachAbortSignal();
    activeAbortSignal = signal;
    signal.addEventListener('abort', onNavigationAbort, { once: true });
  };

  const onNavigateError = () => {
    if (capturingNavigation || !navigatingToShare) return;
    resetNavigationLatch();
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
    const targetHref = resolveSameOriginExcludedUrl(anchor.href, win.location, isExcludedPath);
    if (!targetHref) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    forceDocumentNavigation(targetHref, 'assign');
  };

  win.addEventListener('popstate', onPopState, true);
  win.addEventListener('pageshow', onPageShow, true);
  win.addEventListener('pagehide', onPageHide, true);
  doc.addEventListener('click', onClick, true);
  if (navigation) {
    navigation.addEventListener('navigate', onNavigate);
    navigation.addEventListener('navigateerror', onNavigateError);
  }

  function enforceForPathname(pathname: string | null | undefined): boolean {
    if (navigatingToShare || disposed || !isActive()) return false;
    const excludedLocation = isExcludedPath(win.location.pathname);
    const excludedPathname = isExcludedPath(pathname);
    if (!excludedLocation && !excludedPathname) return false;
    const targetHref = excludedLocation
      ? win.location.href
      : resolveSameOriginExcludedUrl(pathname, win.location, isExcludedPath) ?? win.location.href;
    forceDocumentNavigation(targetHref, 'replace');
    return true;
  }

  function dispose(): void {
    disposed = true;
    clearPendingRecovery();
    navigatingToShare = false;
    win.removeEventListener('popstate', onPopState, true);
    win.removeEventListener('pageshow', onPageShow, true);
    win.removeEventListener('pagehide', onPageHide, true);
    doc.removeEventListener('click', onClick, true);
    if (navigation) {
      navigation.removeEventListener('navigate', onNavigate);
      navigation.removeEventListener('navigateerror', onNavigateError);
    }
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
