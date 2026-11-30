'use client';

import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useTournament } from '@/contexts/TournamentContext';
import { authClient } from '@/lib/auth/client';
import { sessionUserId } from '@/lib/auth/session-user';
import { LOCAL_DATA_CHANGED_EVENT, onDataChange } from '@/lib/storage';
import { fetchSyncApi } from '@/lib/sync/api';
import { importCandidates, noteLocalChanges } from '@/lib/sync/engine';
import { localPlayerLists, readLocalPlayerLists, readLocalTournaments, tournamentsFromRecords } from '@/lib/sync/local-data';
import { idsSyncedByOtherUsers, loadSyncMeta, saveSyncMeta, type SyncMeta } from '@/lib/sync/meta';
import { syncCollection, type LocalCollection, type SyncApi, type SyncOutcome } from '@/lib/sync/runner';
import { SYNC_COLLECTIONS, type SyncCollection } from '@/lib/sync/types';
import { ImportPrompt } from './ImportPrompt';

/**
 * Cloud sync for signed-in users (BM-8). Guests never reach any of this: without a
 * session the provider renders its children and makes no requests.
 *
 * localStorage stays the app's working copy (and the offline cache). While signed in,
 * each pass uploads local changes, downloads changes from other devices and settles
 * conflicts by last write wins (lib/sync/engine.ts). Passes run on sign-in, a second
 * after a local change, when the browser comes back online or the tab regains focus,
 * and every minute.
 */

export type SyncStatus = 'signed-out' | 'syncing' | 'synced' | 'offline' | 'error' | 'unavailable';

export interface ImportOffer {
  tournaments: number;
  playerLists: number;
}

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

const DETAILS: Record<Exclude<SyncOutcome, 'synced'>, string> = {
  offline: "You're offline. Changes are saved in this browser and sync when you reconnect.",
  unauthorized: 'Your session has expired. Sign in again to sync; changes are saved in this browser.',
  unavailable: "Cloud sync isn't available right now. Your data is saved in this browser.",
  error: "Some changes couldn't sync. They're saved in this browser and sync will retry.",
};

function statusFor(outcome: SyncOutcome): SyncView['status'] {
  if (outcome === 'synced') return 'synced';
  if (outcome === 'offline') return 'offline';
  if (outcome === 'unavailable') return 'unavailable';
  return 'error';
}

const PASS_INTERVAL_MS = 60_000;
const CHANGE_DEBOUNCE_MS = 1_000;

interface Controls {
  importNow(): void;
  keepLocal(): void;
  later(): void;
  syncNow(): void;
}

export function SyncProvider({ children, api = fetchSyncApi }: { children: React.ReactNode; api?: SyncApi }) {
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
    const storage = window.localStorage;
    let disposed = false;
    let running = false;
    let again = false;
    let dismissed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let meta: SyncMeta = loadSyncMeta(storage, userId);

    const locals: Record<SyncCollection, LocalCollection> = {
      tournaments: {
        read: readLocalTournaments,
        apply({ upsert, remove }) {
          const { tournaments, rejected } = tournamentsFromRecords(upsert);
          applyTournamentsRef.current({ upsert: tournaments, remove });
          return { rejected };
        },
      },
      'player-lists': localPlayerLists,
    };

    // Records already in this browser at sign-in need the import prompt; anything created
    // after that while signed in is uploaded without asking
    const baseline: Record<SyncCollection, Set<string>> = {
      tournaments: new Set(readLocalTournaments().map((item) => item.id)),
      'player-lists': new Set(readLocalPlayerLists().map((item) => item.id)),
    };

    const save = () => {
      try {
        saveSyncMeta(storage, userId, meta);
      } catch (error) {
        console.error('Could not save sync state:', error);
      }
    };

    const candidates = (collection: SyncCollection) =>
      importCandidates(
        locals[collection].read(),
        meta.collections[collection],
        idsSyncedByOtherUsers(storage, userId, collection)
      ).filter((id) => baseline[collection].has(id));

    const keepCandidatesLocal = () => {
      for (const collection of SYNC_COLLECTIONS) {
        const state = meta.collections[collection];
        const localOnly = [...new Set([...state.localOnly, ...candidates(collection)])];
        meta = { ...meta, collections: { ...meta.collections, [collection]: { ...state, localOnly } } };
      }
      save();
    };

    // "Keep on this device" is remembered: later records from guest sessions stay local too
    if (meta.importChoice === 'declined') keepCandidatesLocal();

    const currentOffer = (): ImportOffer | null => {
      if (meta.importChoice !== null || dismissed) return null;
      const offer = { tournaments: candidates('tournaments').length, playerLists: candidates('player-lists').length };
      return offer.tournaments + offer.playerLists > 0 ? offer : null;
    };

    const syncedIds = () => new Set(Object.keys(meta.collections.tournaments.tracked));

    const publish = (patch: Partial<Omit<SyncView, 'userId'>>) => {
      if (disposed) return;
      setView((previous) => ({
        userId,
        status: 'syncing',
        detail: null,
        lastSyncedAt: null,
        offer: null,
        syncedTournamentIds: syncedIds(),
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
      let outcome: SyncOutcome = 'synced';
      try {
        for (const collection of SYNC_COLLECTIONS) {
          const exclude = idsSyncedByOtherUsers(storage, userId, collection);
          const result = await syncCollection({
            collection,
            api,
            local: locals[collection],
            state: meta.collections[collection],
            now: Date.now,
            shouldUpload: (id) =>
              !exclude.has(id) && (meta.importChoice === 'imported' || !baseline[collection].has(id)),
          });
          // localOnly may have changed (Keep on this device) while the pass ran
          const localOnly = meta.collections[collection].localOnly;
          meta = { ...meta, collections: { ...meta.collections, [collection]: { ...result.state, localOnly } } };
          save();
          if (result.outcome !== 'synced') {
            outcome = result.outcome;
            if (outcome !== 'error') break;
          }
        }
      } catch (error) {
        console.error('Sync failed:', error);
        outcome = 'error';
      } finally {
        running = false;
      }
      // The connection dropped while this pass ran (the offline event already published)
      if (!navigator.onLine) outcome = 'offline';
      publish({
        status: statusFor(outcome),
        detail: outcome === 'synced' ? null : DETAILS[outcome],
        ...(outcome === 'synced' ? { lastSyncedAt: Date.now(), offer: currentOffer() } : {}),
        syncedTournamentIds: syncedIds(),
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

    const noteChange = (collection: SyncCollection) => () => {
      meta = {
        ...meta,
        collections: {
          ...meta.collections,
          [collection]: noteLocalChanges(meta.collections[collection], locals[collection].read(), Date.now()),
        },
      };
      save();
      schedule(CHANGE_DEBOUNCE_MS);
    };

    controlsRef.current = {
      importNow() {
        meta = { ...meta, importChoice: 'imported' };
        save();
        publish({ offer: null });
        schedule(0);
      },
      keepLocal() {
        keepCandidatesLocal();
        meta = { ...meta, importChoice: 'declined' };
        save();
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
      onDataChange(LOCAL_DATA_CHANGED_EVENT, collection, noteChange(collection))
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
  }, [userId, api]);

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
