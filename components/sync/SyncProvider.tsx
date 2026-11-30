'use client';

import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useTournament } from '@/contexts/TournamentContext';
import { authClient } from '@/lib/auth/client';
import { sessionUserId } from '@/lib/auth/session-user';
import { LOCAL_DATA_CHANGED_EVENT, onDataChange } from '@/lib/storage';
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
import { localPlayerLists, readLocalPlayerLists, readLocalTournaments, tournamentsFromRecords } from '@/lib/sync/local-data';
import type { LocalCollection, SyncApi, SyncOutcome } from '@/lib/sync/runner';
import { SYNC_COLLECTIONS, type SyncCollection } from '@/lib/sync/types';
import { ImportPrompt } from './ImportPrompt';

export type { ImportOffer } from '@/lib/sync/coordinator';

/**
 * Cloud sync for signed-in users (BM-8). Guests never reach any of this: without a
 * session the provider renders its children and makes no requests.
 *
 * Each sign-in gets its own sync session bound to that user id. Signing out or
 * switching accounts ends it: an unfinished pass stops before its next request or
 * local write, and the API refuses any request named for another account.
 *
 * localStorage stays the app's working copy (and the offline cache). While signed in,
 * each pass uploads local changes, downloads changes from other devices and settles
 * conflicts by last write wins (lib/sync/engine.ts). Passes run on sign-in, a second
 * after a local change, when the browser comes back online or the tab regains focus,
 * and every minute; the user's tabs take turns (lib/sync/coordinator.ts).
 */

export type SyncStatus = 'signed-out' | 'syncing' | 'synced' | 'offline' | 'error' | 'unavailable';

interface SyncView {
  userId: string;
  status: Exclude<SyncStatus, 'signed-out'>;
  detail: string | null;
  lastSyncedAt: number | null;
  offer: ImportOffer | null;
  syncedTournamentIds: ReadonlySet<string>;
}

interface SyncContextValue {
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
  offline: "You're offline. Changes are saved in this browser and sync when you reconnect.",
  unauthorized: 'Your session has expired. Sign in again to sync; changes are saved in this browser.',
  unavailable: "Cloud sync isn't available right now. Your data is saved in this browser.",
  error: "Some changes couldn't sync. They're saved in this browser and sync will retry.",
};

function statusFor(outcome: ReportedOutcome): SyncView['status'] {
  if (outcome === 'synced') return 'synced';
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

export function SyncProvider({
  children,
  createApi = createSyncApi,
}: {
  children: React.ReactNode;
  /** Builds the account-bound API client (injectable for tests) */
  createApi?: (userId: string) => SyncApi;
}) {
  const { data: session } = authClient.useSession();
  const userId = sessionUserId(session);
  const { applySyncedTournaments } = useTournament();
  const applyTournamentsRef = useRef(applySyncedTournaments);
  const controlsRef = useRef<Controls | null>(null);
  const [view, setView] = useState<SyncView | null>(null);

  useEffect(() => {
    applyTournamentsRef.current = applySyncedTournaments;
  }, [applySyncedTournaments]);

  useEffect(() => {
    if (!userId) return;
    let disposed = false;
    let running = false;
    let again = false;
    let dismissed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const locals: Record<SyncCollection, LocalCollection> = {
      tournaments: {
        read: readLocalTournaments,
        apply({ upsert, remove }) {
          const { tournaments, rejected } = tournamentsFromRecords(upsert);
          const saved = applyTournamentsRef.current({ upsert: tournaments, remove });
          return { rejected, saved };
        },
      },
      'player-lists': localPlayerLists,
    };

    const deps: SyncSessionDeps = {
      storage: window.localStorage,
      userId,
      api: createApi(userId),
      locals,
      // Records already in this browser at sign-in need the import prompt; anything created
      // after that while signed in is uploaded without asking
      baseline: {
        tournaments: new Set(readLocalTournaments().map((item) => item.id)),
        'player-lists': new Set(readLocalPlayerLists().map((item) => item.id)),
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
        ...(outcome === 'synced'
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
        importAll(deps);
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
      status: userId ? (current?.status ?? 'syncing') : 'signed-out',
      detail: current?.detail ?? null,
      lastSyncedAt: current?.lastSyncedAt ?? null,
      syncedTournamentIds: current?.syncedTournamentIds ?? EMPTY_IDS,
      syncNow: () => controlsRef.current?.syncNow(),
    }),
    [userId, current]
  );

  return (
    <SyncContext.Provider value={value}>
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
