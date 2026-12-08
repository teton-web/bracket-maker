'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';
import { useTournament } from '@/contexts/TournamentContext';
import { authClient } from '@/lib/auth/client';
import { sessionUserId } from '@/lib/auth/session-user';
import { isSharePath } from '@/lib/share/privacy';
import {
  LOCAL_DATA_CHANGED_EVENT,
  SYNCED_DATA_APPLIED_EVENT,
  announceDataChange,
  onDataChange,
} from '@/lib/storage';
import { createSyncApi } from '@/lib/sync/api';
import {
  applyRememberedChoice,
  importAll,
  importOffer,
  keepLocal,
  recordLocalChange,
  runSyncPass,
  syncedTournamentIds,
  type ImportOffer,
  type SyncSessionDeps,
} from '@/lib/sync/coordinator';
import {
  localPlayerListsFor,
  migrateLegacyAccountStorage,
  readInvalidLocalTournamentIds,
  readLocalPlayerLists,
  readLocalTournaments,
  tournamentsFromRecords,
} from '@/lib/sync/local-data';
import type { LocalCollection, SyncApi, SyncOutcome } from '@/lib/sync/runner';
import { SYNC_COLLECTIONS, type SyncCollection } from '@/lib/sync/types';
import { ImportPrompt } from './ImportPrompt';

export type { ImportOffer } from '@/lib/sync/coordinator';

/**
 * Cloud sync for signed-in users (BM-8). Guests and read-only share routes never reach
 * any of this: without an active non-share session the provider renders its children and
 * makes no sync requests.
 *
 * Each sign-in gets its own sync session and per-account working copy in localStorage,
 * separate from guest storage. Signing out or switching accounts ends the session: an
 * unfinished pass stops before its next request or local write, and the API refuses any
 * request named for another account.
 */

export type SyncStatus =
  | 'signed-out'
  | 'syncing'
  | 'synced'
  | 'needs-attention'
  | 'offline'
  | 'error'
  | 'unavailable';

interface SyncView {
  userId: string;
  status: Exclude<SyncStatus, 'signed-out'>;
  detail: string | null;
  lastSyncedAt: number | null;
  offer: ImportOffer | null;
  syncedTournamentIds: ReadonlySet<string>;
}

interface SyncContextValue {
  userId: string | null;
  /** True while the initial non-share session lookup has not settled yet */
  isSessionPending: boolean;
  status: SyncStatus;
  /** Why sync isn't 'synced', for the status tooltip */
  detail: string | null;
  lastSyncedAt: number | null;
  /** Tournaments stored in the signed-in user's account */
  syncedTournamentIds: ReadonlySet<string>;
  syncNow(): void;
}

const EMPTY_IDS: ReadonlySet<string> = new Set();

const SyncContext = createContext<SyncContextValue>({
  userId: null,
  isSessionPending: false,
  status: 'signed-out',
  detail: null,
  lastSyncedAt: null,
  syncedTournamentIds: EMPTY_IDS,
  syncNow: () => {},
});

export function useSync(): SyncContextValue {
  return useContext(SyncContext);
}

type ReportedOutcome = Exclude<SyncOutcome, 'cancelled'>;

const DETAILS: Record<Exclude<ReportedOutcome, 'synced'>, string> = {
  'needs-attention':
    "Some cloud records couldn't be loaded on this device. Other records still sync; update the app or reduce oversized items on another device to recover them.",
  offline: "You're offline. Changes are saved in this browser and sync when you reconnect.",
  unauthorized: 'Your session has expired. Sign in again to sync; changes are saved in this browser.',
  unavailable: "Cloud sync isn't available right now. Your data is saved in this browser.",
  error: "Some changes couldn't sync. They're saved in this browser and sync will retry.",
};

function statusFor(outcome: ReportedOutcome): SyncView['status'] {
  if (outcome === 'synced') return 'synced';
  if (outcome === 'needs-attention') return 'needs-attention';
  if (outcome === 'offline') return 'offline';
  if (outcome === 'unavailable') return 'unavailable';
  return 'error';
}

const PASS_INTERVAL_MS = 60_000;
const CHANGE_DEBOUNCE_MS = 1_000;

/** Passes of one user's tabs take turns (Web Locks); without Web Locks a tab runs alone. */
function lockFor(userId: string): SyncSessionDeps['withLock'] {
  return <T,>(pass: () => Promise<T>): Promise<T> =>
    typeof navigator !== 'undefined' && navigator.locks
      ? (navigator.locks.request(`bracket-maker-sync:${userId}`, pass) as Promise<T>)
      : pass();
}

interface Controls {
  importNow(): void;
  keepLocal(): void;
  later(): void;
  syncNow(): void;
}

type SyncSessionHook = () => { data: unknown; isPending?: boolean };

const defaultUseSession: SyncSessionHook = () => authClient.useSession();

function SyncSessionBridge({
  useSession,
  onChange,
}: {
  useSession: SyncSessionHook;
  onChange: (next: { userId: string | null; isPending: boolean }) => void;
}) {
  const { data: session, isPending } = useSession();
  const userId = sessionUserId(session);
  useEffect(() => {
    onChange({ userId, isPending: Boolean(isPending) });
  }, [userId, isPending, onChange]);
  return null;
}

export function SyncProvider({
  children,
  createApi = createSyncApi,
  useSession = defaultUseSession,
}: {
  children: React.ReactNode;
  /** Builds the account-bound API client (injectable for tests) */
  createApi?: (userId: string) => SyncApi;
  /** Session hook override for tests */
  useSession?: SyncSessionHook;
}) {
  const pathname = usePathname();
  const sharePage = isSharePath(pathname);
  const [sessionState, setSessionState] = useState<{ userId: string | null; isPending: boolean }>(() => ({
    userId: null,
    isPending: !sharePage,
  }));
  const handleSessionChange = useCallback((next: { userId: string | null; isPending: boolean }) => {
    if (next.userId && typeof window !== 'undefined') {
      migrateLegacyAccountStorage(window.localStorage, next.userId);
    }
    setSessionState((prev) =>
      prev.userId === next.userId && prev.isPending === next.isPending ? prev : next
    );
  }, []);
  const userId = sharePage ? null : sessionState.userId;
  const isSessionPending = sharePage ? false : sessionState.isPending;
  const { applySyncedTournaments, reloadAccountTournaments } = useTournament();
  const applyTournamentsRef = useRef(applySyncedTournaments);
  const reloadTournamentsRef = useRef(reloadAccountTournaments);
  const controlsRef = useRef<Controls | null>(null);
  const [view, setView] = useState<SyncView | null>(null);

  useEffect(() => {
    applyTournamentsRef.current = applySyncedTournaments;
    reloadTournamentsRef.current = reloadAccountTournaments;
  }, [applySyncedTournaments, reloadAccountTournaments]);

  useEffect(() => {
    if (!userId) return;
    let disposed = false;
    let running = false;
    let again = false;
    let dismissed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const ensureLegacyMigration = () => {
      const migrated = migrateLegacyAccountStorage(window.localStorage, userId);
      if (migrated.tournaments) {
        reloadTournamentsRef.current(userId);
        announceDataChange(SYNCED_DATA_APPLIED_EVENT, 'tournaments', undefined, userId);
      }
      if (migrated.playerLists) {
        announceDataChange(SYNCED_DATA_APPLIED_EVENT, 'player-lists', undefined, userId);
      }
    };

    ensureLegacyMigration();

    const locals: Record<SyncCollection, LocalCollection> = {
      tournaments: {
        read: () => readLocalTournaments(userId),
        readInvalidIds: () => readInvalidLocalTournamentIds(userId),
        apply({ upsert, remove }) {
          const { tournaments, rejected } = tournamentsFromRecords(upsert);
          const saved = applyTournamentsRef.current({ upsert: tournaments, remove }, userId);
          return { rejected, saved };
        },
      },
      'player-lists': localPlayerListsFor(userId),
    };

    const guestLocals: SyncSessionDeps['guestLocals'] = {
      tournaments: { read: () => readLocalTournaments(null) },
      'player-lists': { read: () => readLocalPlayerLists(null) },
    };

    const deps: SyncSessionDeps = {
      storage: window.localStorage,
      userId,
      api: createApi(userId),
      locals,
      guestLocals,
      // Guest records already in this browser at sign-in need the import prompt; anything
      // created while signed in lives in this account's working copy and uploads without asking
      baseline: {
        tournaments: new Set(readLocalTournaments(null).map((item) => item.id)),
        'player-lists': new Set(readLocalPlayerLists(null).map((item) => item.id)),
      },
      now: Date.now,
      isActive: () => !disposed,
      withLock: lockFor(userId),
    };

    applyRememberedChoice(deps);

    const publish = (patch: Partial<Omit<SyncView, 'userId'>>) => {
      if (disposed) return;
      setView((previous) => ({
        userId,
        status: 'syncing',
        detail: null,
        lastSyncedAt: null,
        offer: null,
        syncedTournamentIds: syncedTournamentIds(deps),
        ...(previous?.userId === userId ? previous : {}),
        ...patch,
      }));
    };

    const runPass = async () => {
      if (disposed) return;
      if (running) {
        again = true;
        return;
      }
      if (!navigator.onLine) {
        publish({ status: 'offline', detail: DETAILS.offline });
        return;
      }
      running = true;
      publish({ status: 'syncing', detail: null });
      let outcome: SyncOutcome;
      try {
        ensureLegacyMigration();
        outcome = await runSyncPass(deps);
      } catch (error) {
        console.error('Sync failed:', error);
        outcome = 'error';
      } finally {
        running = false;
      }
      if (disposed || outcome === 'cancelled') return;
      // The connection dropped while this pass ran (the offline event already published)
      if (!navigator.onLine) outcome = 'offline';
      publish({
        status: statusFor(outcome),
        detail: outcome === 'synced' ? null : DETAILS[outcome],
        ...(outcome === 'synced' || outcome === 'needs-attention'
          ? { lastSyncedAt: Date.now(), offer: dismissed ? null : importOffer(deps) }
          : {}),
        syncedTournamentIds: syncedTournamentIds(deps),
      });
      if (again && !disposed) {
        again = false;
        schedule(0);
      }
    };

    const schedule = (delay: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => void runPass(), delay);
    };

    controlsRef.current = {
      importNow() {
        if (!importAll(deps)) {
          publish({ status: 'error', detail: DETAILS.error });
          return;
        }
        reloadTournamentsRef.current(userId);
        announceDataChange(SYNCED_DATA_APPLIED_EVENT, 'tournaments', undefined, userId);
        publish({ offer: null });
        schedule(0);
      },
      keepLocal() {
        keepLocal(deps);
        publish({ offer: null });
      },
      later() {
        dismissed = true;
        publish({ offer: null });
      },
      syncNow() {
        schedule(0);
      },
    };

    const unsubscribers = SYNC_COLLECTIONS.map((collection) =>
      onDataChange(LOCAL_DATA_CHANGED_EVENT, collection, (detail) => {
        if (detail.ownerId !== undefined && detail.ownerId !== userId) return;
        recordLocalChange(deps, collection, detail.deleted);
        schedule(CHANGE_DEBOUNCE_MS);
      })
    );
    const onOnline = () => schedule(0);
    const onOffline = () => publish({ status: 'offline', detail: DETAILS.offline });
    const onVisible = () => {
      if (document.visibilityState === 'visible') schedule(0);
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    document.addEventListener('visibilitychange', onVisible);
    const interval = setInterval(() => schedule(0), PASS_INTERVAL_MS);
    schedule(0);

    return () => {
      disposed = true;
      controlsRef.current = null;
      clearTimeout(timer);
      clearInterval(interval);
      unsubscribers.forEach((unsubscribe) => unsubscribe());
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [userId, createApi]);

  const current = userId && view?.userId === userId ? view : null;

  const value = useMemo<SyncContextValue>(
    () => ({
      userId,
      isSessionPending,
      status: userId ? (current?.status ?? 'syncing') : 'signed-out',
      detail: current?.detail ?? null,
      lastSyncedAt: current?.lastSyncedAt ?? null,
      syncedTournamentIds: current?.syncedTournamentIds ?? EMPTY_IDS,
      syncNow: () => controlsRef.current?.syncNow(),
    }),
    [userId, isSessionPending, current]
  );

  return (
    <SyncContext.Provider value={value}>
      {sharePage ? null : <SyncSessionBridge useSession={useSession} onChange={handleSessionChange} />}
      {children}
      {current?.offer ? (
        <ImportPrompt
          offer={current.offer}
          onImport={() => controlsRef.current?.importNow()}
          onKeepLocal={() => controlsRef.current?.keepLocal()}
          onLater={() => controlsRef.current?.later()}
        />
      ) : null}
    </SyncContext.Provider>
  );
}
