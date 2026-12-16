'use client';

import React, { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { usePathname } from 'next/navigation';
import { v4 as uuidv4 } from 'uuid';
import type { Tournament, Player, Match, TournamentFormat, TournamentFormatConfig } from '@/types/tournament';
import {
  generateBracket,
  updateMatchResult,
  resetDownstreamMatches,
  forceMatchWinner as forceMatchWinnerLib,
  overrideMatchPlayers as overrideMatchPlayersLib,
  generateSwissNextRound,
  generateKnockoutFromGroups,
  generateKnockoutFromSwiss,
  isTournamentComplete,
} from '@/lib/bracket';
import { isGroupStageComplete, isRoundComplete, countQualifiedPlayers, getPlayerRecord } from '@/lib/standings';
import { useLocalStorage } from '@/hooks/useLocalStorage';
import { useHydrated } from '@/hooks/useHydrated';
import {
  checkProjectedScheduleSize,
  checkTournamentCollectionCounts,
  clampName,
  clampRecordNames,
  formatProjectedScheduleError,
  getMaxPlayersForFormat,
  getSwissFixedMaxRounds,
  partitionTournaments,
  sanitizeTournamentFormatConfig,
} from '@/lib/validators';
import {
  LOCAL_DATA_CHANGED_EVENT,
  STORAGE_KEY,
  SYNCED_DATA_APPLIED_EVENT,
  announceDataChange,
  onDataChange,
  storageKeyFor,
} from '@/lib/storage';
import { authClient } from '@/lib/auth/client';
import { sessionUserId } from '@/lib/auth/session-user';
import { isSharePath } from '@/lib/share/privacy';
import {
  preserveAccountLegacyEntries,
  preserveUnmigratedGuestEntries,
} from '@/lib/sync/legacy-hashes';
import { migrateLegacyAccountStorage, serializeTournament } from '@/lib/sync/local-data';
import { bindPendingRecord, hiddenGuestIdsForUser, syncMetaKey } from '@/lib/sync/meta';
import { toast } from 'sonner';

interface TournamentContextType {
  tournaments: Tournament[];
  currentTournament: Tournament | null;
  isLoading: boolean;
  createTournament: (
    name: string,
    players: Player[],
    format: TournamentFormat,
    formatConfig?: TournamentFormatConfig
  ) => Tournament;
  updateTournament: (tournament: Tournament) => void;
  setCurrentTournament: (id: string | null) => void;
  startTournament: (id: string) => void;
  updateMatch: (
    tournamentId: string,
    matchId: string,
    player1Score: number,
    player2Score: number,
    isReScoring?: boolean
  ) => void;
  deleteTournament: (id: string) => void;
  overrideMatchPlayers: (
    tournamentId: string,
    matchId: string,
    player1Id: string | null,
    player2Id: string | null
  ) => void;
  forceMatchWinner: (
    tournamentId: string,
    matchId: string,
    winnerId: string,
    isForfeited?: boolean
  ) => void;
  advanceSwissRound: (tournamentId: string) => void;
  advanceSwissToKnockout: (tournamentId: string) => void;
  advanceToKnockout: (tournamentId: string) => void;
  /**
   * Store server copies from cloud sync and drop tournaments deleted on another device.
   * Unlike the actions above it doesn't announce a local change, so sync doesn't upload it back.
   * Returns false when they couldn't be saved (storage full); nothing changes then.
   */
  applySyncedTournaments: (changes: { upsert: Tournament[]; remove: string[] }, expectedUserId?: string) => boolean;
  /** Re-read the active account's tournament key from localStorage (e.g. after legacy migration). */
  reloadAccountTournaments: (expectedUserId?: string) => void;
}

function getLocalStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

// Helper to serialize tournaments for storage
function serializeTournaments(tournaments: Tournament[]): unknown[] {
  return tournaments.map(serializeTournament);
}

// Win/loss records derived from played matches (byes don't count). Recomputing
// from scratch keeps stats correct when a match is re-scored and later results reset.
function playersWithRecords(players: Player[], matches: Match[]): Player[] {
  const records = new Map(players.map((p) => [p.id, { wins: 0, losses: 0 }]));
  for (const match of matches) {
    if (!match.winnerId || match.isBye || !match.player1Id || !match.player2Id) continue;
    const loserId = match.winnerId === match.player1Id ? match.player2Id : match.player1Id;
    const winnerRecord = records.get(match.winnerId);
    const loserRecord = records.get(loserId);
    if (winnerRecord) winnerRecord.wins++;
    if (loserRecord) loserRecord.losses++;
  }
  return players.map((p) => ({ ...p, ...records.get(p.id) }));
}

// Apply new match results: refresh records and set status from whether the
// tournament is actually finished (an edit can reopen a completed tournament).
function withMatches(tournament: Tournament, matches: Match[]): Tournament {
  const isComplete = isTournamentComplete(tournament, matches);
  return {
    ...tournament,
    players: playersWithRecords(tournament.players, matches),
    matches,
    status: isComplete ? 'completed' : 'active',
    completedAt: isComplete ? (tournament.completedAt ?? new Date()) : null,
  };
}

const TournamentContext = createContext<TournamentContextType | undefined>(
  undefined
);

type SessionHook = () => { data: unknown; isPending: boolean };

const defaultUseSession: SessionHook = () => authClient.useSession();

function SessionBridge({
  useSession,
  onChange,
}: {
  useSession: SessionHook;
  onChange: (next: { userId: string | null; isPending: boolean }) => void;
}) {
  const { data: session, isPending } = useSession();
  const userId = sessionUserId(session);
  useEffect(() => {
    onChange({ userId, isPending });
  }, [userId, isPending, onChange]);
  return null;
}

export function TournamentProvider({
  children,
  useSession = defaultUseSession,
}: {
  children: React.ReactNode;
  /** Session hook override for tests */
  useSession?: SessionHook;
}) {
  const pathname = usePathname();
  const sharePage = isSharePath(pathname);
  const [sessionState, setSessionState] = useState<{ userId: string | null; isPending: boolean }>(() => ({
    userId: null,
    isPending: !sharePage,
  }));
  const handleSessionChange = useCallback((next: { userId: string | null; isPending: boolean }) => {
    if (next.userId) {
      const storage = getLocalStorage();
      if (storage) migrateLegacyAccountStorage(storage, next.userId);
    }
    setSessionState((prev) =>
      prev.userId === next.userId && prev.isPending === next.isPending ? prev : next
    );
  }, []);

  const userId = sharePage ? null : sessionState.userId;
  const isSessionPending = sharePage ? false : sessionState.isPending;

  return (
    <>
      {sharePage ? null : <SessionBridge useSession={useSession} onChange={handleSessionChange} />}
      <TournamentProviderInner userId={userId} isSessionPending={isSessionPending}>
        {children}
      </TournamentProviderInner>
    </>
  );
}

function TournamentProviderInner({
  userId,
  isSessionPending,
  children,
}: {
  userId: string | null;
  isSessionPending: boolean;
  children: React.ReactNode;
}) {
  const [rawGuestTournaments, setRawGuestTournaments, reloadGuestStorage] = useLocalStorage<unknown[]>(
    STORAGE_KEY,
    []
  );
  const accountKey = userId ? storageKeyFor('tournaments', userId) : STORAGE_KEY;
  const [rawAccountTournaments, setRawAccountTournaments, reloadAccountStorage] = useLocalStorage<unknown[]>(
    accountKey,
    []
  );
  // Loading until hydrated (and until session resolves on non-share pages so signed-in
  // tournament pages don't flash "not found" before switching to the account working copy)
  const hydrated = useHydrated();
  const isLoading = !hydrated || isSessionPending;
  const [currentTournament, setCurrentTournamentState] =
    useState<Tournament | null>(null);
  const [metaVersion, setMetaVersion] = useState(0);

  // Refresh guest storage on scope changes (e.g. legacy migration removing migrated entries)
  useEffect(() => {
    reloadGuestStorage();
  }, [userId, reloadGuestStorage]);

  // Refresh account storage and guest-visibility filter when sync updates bookkeeping or migrated data
  useEffect(() => {
    if (!userId) return;
    const unsubscribe = onDataChange(SYNCED_DATA_APPLIED_EVENT, 'tournaments', (detail) => {
      if (detail.ownerId !== undefined && detail.ownerId !== userId) return;
      reloadAccountStorage();
      reloadGuestStorage();
      setMetaVersion((v) => v + 1);
    });
    const metaKey = syncMetaKey(userId);
    const onStorage = (event: StorageEvent) => {
      const storage = getLocalStorage();
      if (!storage || event.storageArea !== storage) return;
      if (event.key === null || event.key === metaKey) setMetaVersion((v) => v + 1);
    };
    window.addEventListener('storage', onStorage);
    return () => {
      unsubscribe();
      window.removeEventListener('storage', onStorage);
    };
  }, [userId, reloadAccountStorage, reloadGuestStorage]);

  // Hydrate tournaments from localStorage - memoize to prevent recreation on every render.
  // Entries that fail validation are set aside, not dropped: they are written back
  // unchanged on every save, so a bad or newer-format record is never erased.
  const guestParsed = useMemo(
    () => partitionTournaments(rawGuestTournaments),
    [rawGuestTournaments]
  );
  const accountParsed = useMemo(
    () => (userId ? partitionTournaments(rawAccountTournaments) : guestParsed),
    [userId, rawAccountTournaments, guestParsed]
  );

  const tournaments = useMemo(() => {
    void metaVersion;
    if (!userId) return guestParsed.valid;
    const storage = getLocalStorage();
    if (!storage) return accountParsed.valid;
    const accountIds = new Set(accountParsed.valid.map((t) => t.id));
    const hidden = hiddenGuestIdsForUser(storage, userId, 'tournaments');
    const visibleGuest = guestParsed.valid.filter((t) => !accountIds.has(t.id) && !hidden.has(t.id));
    return [...accountParsed.valid, ...visibleGuest];
  }, [userId, accountParsed.valid, guestParsed.valid, metaVersion]);

  const invalidEntries = userId ? accountParsed.invalid : guestParsed.invalid;
  const accountInvalidRef = useRef<unknown[]>(accountParsed.invalid);
  const guestInvalidRef = useRef<unknown[]>(guestParsed.invalid);
  const warnedAboutInvalidRef = useRef(false);
  useEffect(() => {
    accountInvalidRef.current = accountParsed.invalid;
    guestInvalidRef.current = guestParsed.invalid;
    if (invalidEntries.length > 0 && !warnedAboutInvalidRef.current) {
      warnedAboutInvalidRef.current = true;
      const count = invalidEntries.length;
      console.warn('Saved tournaments that failed validation (kept in storage):', invalidEntries);
      // Deferred so the Toaster (mounted after this provider) has subscribed first
      setTimeout(() => {
        toast.warning(
          `${count} saved tournament${count > 1 ? 's' : ''} couldn't be loaded. ` +
            `${count > 1 ? "They're" : "It's"} kept in storage unchanged and included in backups.`
        );
      }, 0);
    }
  }, [accountParsed.invalid, guestParsed.invalid, invalidEntries]);

  // Latest tournaments, including writes made earlier in the same event handler.
  // Actions read from here instead of the render-time `tournaments`, so calling
  // two of them in a row (e.g. create then start) doesn't lose the first write.
  const userIdRef = useRef<string | null>(userId);
  const accountTournamentsRef = useRef<Tournament[]>(accountParsed.valid);
  const guestTournamentsRef = useRef<Tournament[]>(guestParsed.valid);
  const tournamentsRef = useRef<Tournament[]>(tournaments);
  useEffect(() => {
    userIdRef.current = userId;
    accountTournamentsRef.current = accountParsed.valid;
    guestTournamentsRef.current = guestParsed.valid;
    tournamentsRef.current = tournaments;
  }, [userId, accountParsed.valid, guestParsed.valid, tournaments]);

  const syncVisibleRef = useCallback((account: Tournament[], guest: Tournament[]) => {
    const activeUser = userIdRef.current;
    if (!activeUser) {
      tournamentsRef.current = guest;
      return;
    }
    const storage = getLocalStorage();
    if (!storage) {
      tournamentsRef.current = account;
      return;
    }
    const accountIds = new Set(account.map((t) => t.id));
    const hidden = hiddenGuestIdsForUser(storage, activeUser, 'tournaments');
    tournamentsRef.current = [...account, ...guest.filter((t) => !accountIds.has(t.id) && !hidden.has(t.id))];
  }, []);

  const findTournament = (id: string) => tournamentsRef.current.find((t) => t.id === id);

  const writeAccountTournaments = useCallback(
    (
      updated: Tournament[],
      options?: { onlyIfSaved?: boolean; excludeIds?: ReadonlySet<string> }
    ) => {
      const serialized = serializeTournaments(updated);
      let entries: unknown[] = serialized;
      const activeUser = userIdRef.current;
      const storage = getLocalStorage();
      if (activeUser && storage) {
        const key = storageKeyFor('tournaments', activeUser);
        entries = preserveAccountLegacyEntries(
          storage,
          activeUser,
          'tournaments',
          key,
          serialized,
          options?.excludeIds
        );
      }
      const saved = setRawAccountTournaments(
        [...entries, ...accountInvalidRef.current],
        options
      );
      if (saved || !options?.onlyIfSaved) {
        accountTournamentsRef.current = updated;
        syncVisibleRef(updated, guestTournamentsRef.current);
      }
      return saved;
    },
    [setRawAccountTournaments, syncVisibleRef]
  );

  const writeGuestTournaments = useCallback(
    (
      updated: Tournament[],
      options?: { onlyIfSaved?: boolean; excludeIds?: ReadonlySet<string> }
    ) => {
      const serialized = serializeTournaments(updated);
      const storage = getLocalStorage();
      const entries = storage
        ? preserveUnmigratedGuestEntries(
            storage,
            'tournaments',
            STORAGE_KEY,
            (uid) => storageKeyFor('tournaments', uid),
            serialized,
            options?.excludeIds
          )
        : serialized;
      const saved = setRawGuestTournaments(
        [...entries, ...guestInvalidRef.current],
        options
      );
      if (saved || !options?.onlyIfSaved) {
        guestTournamentsRef.current = updated;
        syncVisibleRef(accountTournamentsRef.current, updated);
      }
      return saved;
    },
    [setRawGuestTournaments, syncVisibleRef]
  );

  const reloadAccountTournaments = useCallback(
    (expectedUserId?: string) => {
      if (!userId || (expectedUserId && expectedUserId !== userId)) return;
      reloadAccountStorage();
      reloadGuestStorage();
      setMetaVersion((v) => v + 1);
    },
    [userId, reloadAccountStorage, reloadGuestStorage]
  );

  const applySyncedTournaments = useCallback(
    ({ upsert, remove }: { upsert: Tournament[]; remove: string[] }, expectedUserId?: string) => {
      const activeUser = userIdRef.current;
      if (!activeUser || (expectedUserId && expectedUserId !== activeUser)) return false;
      let baseValid = accountTournamentsRef.current;
      let baseInvalid = accountInvalidRef.current;
      if (typeof window !== 'undefined') {
        try {
          const raw = window.localStorage.getItem(storageKeyFor('tournaments', activeUser));
          if (raw !== null) {
            const parsed = partitionTournaments(JSON.parse(raw));
            baseValid = parsed.valid;
            baseInvalid = parsed.invalid;
          }
        } catch {
          // Keep current in-memory copies if storage cannot be parsed
        }
      }
      const removed = new Set(remove);
      const invalidIds = new Set<string>();
      for (const entry of baseInvalid) {
        if (
          entry &&
          typeof entry === 'object' &&
          !Array.isArray(entry) &&
          typeof (entry as { id?: unknown }).id === 'string' &&
          (entry as { id: string }).id.length > 0
        ) {
          invalidIds.add((entry as { id: string }).id);
        }
      }
      // Map keeps each existing tournament's position; new ones go last
      const byId = new Map(
        baseValid.filter((t) => !removed.has(t.id)).map((t) => [t.id, t] as const)
      );
      for (const tournament of upsert) {
        if (invalidIds.has(tournament.id)) continue;
        byId.set(tournament.id, tournament);
      }
      const updated = [...byId.values()];
      const serialized = serializeTournaments(updated);
      let entries: unknown[] = serialized;
      const storage = getLocalStorage();
      if (storage) {
        const key = storageKeyFor('tournaments', activeUser);
        const upsertedIds = new Set(upsert.map((t) => t.id));
        entries = preserveAccountLegacyEntries(
          storage,
          activeUser,
          'tournaments',
          key,
          serialized,
          upsertedIds
        );
      }
      // Only if saved: sync then knows to keep the revision it had and try again later
      const saved = setRawAccountTournaments(
        [...entries, ...baseInvalid],
        { onlyIfSaved: true }
      );
      if (!saved) return false;
      accountTournamentsRef.current = updated;
      accountInvalidRef.current = baseInvalid;
      syncVisibleRef(updated, guestTournamentsRef.current);
      setMetaVersion((v) => v + 1);
      setCurrentTournamentState((current) => {
        if (!current) return current;
        if (byId.has(current.id)) return byId.get(current.id)!;
        if (removed.has(current.id)) return null;
        return current;
      });
      return true;
    },
    [setRawAccountTournaments, syncVisibleRef]
  );

  const createTournament = (
    name: string,
    players: Player[],
    format: TournamentFormat = 'double-elimination',
    formatConfig?: TournamentFormatConfig
  ): Tournament => {
    const tournament: Tournament = {
      id: uuidv4(),
      name: clampName(name),
      format,
      formatConfig: sanitizeTournamentFormatConfig(format, formatConfig),
      status: 'draft',
      players: players.map((p, index) => ({
        ...p,
        name: clampName(p.name),
        seed: p.seed || index + 1,
      })),
      matches: [],
      createdAt: new Date(),
      completedAt: null,
    };

    const activeUser = userIdRef.current;
    if (activeUser) {
      const updated = [...accountTournamentsRef.current, tournament];
      const storage = getLocalStorage();
      if (storage) {
        bindPendingRecord(storage, activeUser, 'tournaments', tournament.id);
      }
      writeAccountTournaments(updated, { excludeIds: new Set([tournament.id]) });
      announceDataChange(LOCAL_DATA_CHANGED_EVENT, 'tournaments', undefined, activeUser);
    } else {
      const updated = [...guestTournamentsRef.current, tournament];
      writeGuestTournaments(updated, { excludeIds: new Set([tournament.id]) });
      announceDataChange(LOCAL_DATA_CHANGED_EVENT, 'tournaments', undefined, null);
    }
    return tournament;
  };

  const updateTournament = (tournament: Tournament) => {
    const sanitizedConfig = sanitizeTournamentFormatConfig(
      tournament.format,
      tournament.formatConfig,
      { currentSwissRound: tournament.currentSwissRound, matches: tournament.matches }
    );
    const withConfig =
      sanitizedConfig === tournament.formatConfig
        ? tournament
        : { ...tournament, formatConfig: sanitizedConfig };
    const normalized = clampRecordNames(withConfig);
    const activeUser = userIdRef.current;
    if (activeUser && accountTournamentsRef.current.some((t) => t.id === normalized.id)) {
      const updated = accountTournamentsRef.current.map((t) =>
        t.id === normalized.id ? normalized : t
      );
      writeAccountTournaments(updated, { excludeIds: new Set([normalized.id]) });
      announceDataChange(LOCAL_DATA_CHANGED_EVENT, 'tournaments', undefined, activeUser);
    } else {
      const updated = guestTournamentsRef.current.map((t) =>
        t.id === normalized.id ? normalized : t
      );
      writeGuestTournaments(updated, { excludeIds: new Set([normalized.id]) });
      if (!activeUser) {
        announceDataChange(LOCAL_DATA_CHANGED_EVENT, 'tournaments', undefined, null);
      }
    }
    if (currentTournament?.id === normalized.id) {
      setCurrentTournamentState(normalized);
    }
  };

  const setCurrentTournament = useCallback((id: string | null) => {
    if (id === null) {
      setCurrentTournamentState(null);
      return;
    }
    const tournament = tournaments.find((t) => t.id === id);
    setCurrentTournamentState(tournament || null);
  }, [tournaments]);

  const startTournament = (id: string) => {
    const tournament = findTournament(id);
    if (!tournament || tournament.status !== 'draft') return;

    const scheduleError = checkProjectedScheduleSize(
      tournament.format,
      tournament.players.length,
      tournament.formatConfig
    );
    if (scheduleError) {
      toast.error(
        formatProjectedScheduleError(
          tournament.format,
          scheduleError,
          getMaxPlayersForFormat(tournament.format, tournament.formatConfig)
        )
      );
      return;
    }

    const matches = generateBracket(
      tournament.players,
      tournament.format,
      tournament.formatConfig
    );

    const updated: Tournament = {
      ...tournament,
      status: 'active',
      matches,
      currentSwissRound: tournament.format === 'swiss' ? 1 : undefined,
    };

    updateTournament(updated);
  };

  const updateMatch = (
    tournamentId: string,
    matchId: string,
    player1Score: number,
    player2Score: number,
    isReScoring: boolean = false
  ) => {
    const tournament = findTournament(tournamentId);
    if (!tournament) return;

    // Re-scoring clears everything this match fed into before applying the new result
    const startingMatches = isReScoring
      ? resetDownstreamMatches(tournament.matches, matchId)
      : tournament.matches;

    const updatedMatches = updateMatchResult(
      startingMatches,
      matchId,
      player1Score,
      player2Score
    );

    updateTournament(withMatches(tournament, updatedMatches));
  };

  const deleteTournament = (id: string) => {
    const activeUser = userIdRef.current;
    if (activeUser && accountTournamentsRef.current.some((t) => t.id === id)) {
      const updated = accountTournamentsRef.current.filter((t) => t.id !== id);
      writeAccountTournaments(updated);
      announceDataChange(LOCAL_DATA_CHANGED_EVENT, 'tournaments', [id], activeUser);
    } else {
      const updated = guestTournamentsRef.current.filter((t) => t.id !== id);
      writeGuestTournaments(updated);
      if (!activeUser) {
        announceDataChange(LOCAL_DATA_CHANGED_EVENT, 'tournaments', [id], null);
      }
    }
    if (currentTournament?.id === id) {
      setCurrentTournamentState(null);
    }
  };

  const overrideMatchPlayers = (
    tournamentId: string,
    matchId: string,
    player1Id: string | null,
    player2Id: string | null
  ) => {
    const tournament = findTournament(tournamentId);
    if (!tournament) return;

    const targetMatch = tournament.matches.find((m) => m.id === matchId);
    if (targetMatch && targetMatch.bracket === 'group' && targetMatch.groupId) {
      if (player1Id !== null && player2Id !== null && player1Id === player2Id) {
        toast.error('Cannot assign the same player to both slots');
        return;
      }
      const playerIds = new Set(tournament.players.map((p) => p.id));
      const otherGroupPlayers = new Set<string>();
      for (const player of tournament.players) {
        if (player.groupId && player.groupId !== targetMatch.groupId) {
          otherGroupPlayers.add(player.id);
        }
      }
      for (const m of tournament.matches) {
        if (m.bracket !== 'group' || !m.groupId || m.groupId === targetMatch.groupId) continue;
        if (m.player1Id) otherGroupPlayers.add(m.player1Id);
        if (m.player2Id) otherGroupPlayers.add(m.player2Id);
      }
      for (const pid of [player1Id, player2Id]) {
        if (pid === null) continue;
        if (!playerIds.has(pid) || otherGroupPlayers.has(pid)) {
          toast.error('Players in a group match must belong to that group');
          return;
        }
      }
    }

    const updatedMatches = overrideMatchPlayersLib(
      tournament.matches,
      matchId,
      player1Id,
      player2Id
    );

    const updated: Tournament = {
      ...tournament,
      matches: updatedMatches,
    };

    updateTournament(updated);
    toast.success('Match players updated');
  };

  const forceMatchWinner = (
    tournamentId: string,
    matchId: string,
    winnerId: string,
    isForfeited: boolean = false
  ) => {
    const tournament = findTournament(tournamentId);
    if (!tournament) return;

    const updatedMatches = forceMatchWinnerLib(
      tournament.matches,
      matchId,
      winnerId,
      isForfeited
    );

    updateTournament(withMatches(tournament, updatedMatches));
    toast.success(isForfeited ? 'Match forfeited' : 'Winner declared');
  };

  const advanceSwissRound = (tournamentId: string) => {
    const tournament = findTournament(tournamentId);
    if (!tournament || tournament.format !== 'swiss') return;

    const currentRound = tournament.currentSwissRound || 1;
    const isQualificationMode = tournament.formatConfig?.winsToQualify !== undefined;

    // Check if current round is complete
    if (!isRoundComplete(tournament.matches, currentRound)) {
      toast.error('Complete all matches in the current round first');
      return;
    }

    if (isQualificationMode) {
      // In qualification mode, check if enough players have qualified
      // Use match data instead of player.wins for accurate counting
      const winsToQualify = tournament.formatConfig?.winsToQualify || 3;
      const qualifiedPlayersCount = countQualifiedPlayers(
        tournament.matches,
        tournament.players,
        winsToQualify
      );

      const targetQualifiers = tournament.formatConfig?.qualifyingPlayers || 8;

      if (qualifiedPlayersCount >= targetQualifiers) {
        toast.info(`Qualification target reached (${qualifiedPlayersCount}/${targetQualifiers}). Use "Advance to Knockout" instead.`);
        return;
      }

      // Generate next round matches
      const newMatches = generateSwissNextRound(
        tournament.players,
        tournament.matches,
        currentRound,
        tournament.formatConfig
      );

      const nextMatches = [...tournament.matches, ...newMatches];
      const countError = checkTournamentCollectionCounts({
        players: tournament.players,
        matches: nextMatches,
      });
      if (countError) {
        toast.error(`Cannot generate next round: schedule exceeds maximum of ${countError.max.toLocaleString()} ${countError.field === 'total' ? 'combined items' : countError.field}`);
        return;
      }

      const updated: Tournament = {
        ...tournament,
        matches: nextMatches,
        currentSwissRound: currentRound + 1,
      };

      updateTournament(updated);
      toast.success(`Qualification Round ${currentRound + 1} generated`);
    } else {
      // Fixed rounds mode
      const totalRounds = getSwissFixedMaxRounds(tournament.players.length, tournament.formatConfig);

      if (currentRound >= totalRounds) {
        toast.info('All Swiss rounds are complete');
        return;
      }

      // Generate next round matches
      const newMatches = generateSwissNextRound(
        tournament.players,
        tournament.matches,
        currentRound,
        tournament.formatConfig
      );

      const nextMatches = [...tournament.matches, ...newMatches];
      const countError = checkTournamentCollectionCounts({
        players: tournament.players,
        matches: nextMatches,
      });
      if (countError) {
        toast.error(`Cannot generate next round: schedule exceeds maximum of ${countError.max.toLocaleString()} ${countError.field === 'total' ? 'combined items' : countError.field}`);
        return;
      }

      const updated: Tournament = {
        ...tournament,
        matches: nextMatches,
        currentSwissRound: currentRound + 1,
      };

      updateTournament(updated);
      toast.success(`Round ${currentRound + 1} generated`);
    }
  };

  const advanceSwissToKnockout = (tournamentId: string) => {
    const tournament = findTournament(tournamentId);
    if (!tournament || tournament.format !== 'swiss') return;

    const isQualificationMode = tournament.formatConfig?.winsToQualify !== undefined;
    if (!isQualificationMode) {
      toast.error('This tournament is not in qualification mode');
      return;
    }

    // Check if qualification target is met using match data for accuracy
    const winsToQualify = tournament.formatConfig?.winsToQualify || 3;
    const qualifiedPlayers = tournament.players.filter((player) => {
      const record = getPlayerRecord(tournament.matches, player.id);
      return record.wins >= winsToQualify;
    });

    const targetQualifiers = tournament.formatConfig?.qualifyingPlayers || 8;
    if (qualifiedPlayers.length < targetQualifiers) {
      toast.error(`Need ${targetQualifiers} qualified players, but only ${qualifiedPlayers.length} have ${winsToQualify} wins`);
      return;
    }

    // Sort qualified players by wins (desc), then by seed (asc)
    const sortedQualifiedPlayers = qualifiedPlayers.sort((a, b) => {
      const recordA = getPlayerRecord(tournament.matches, a.id);
      const recordB = getPlayerRecord(tournament.matches, b.id);
      if (recordB.wins !== recordA.wins) return recordB.wins - recordA.wins;
      return a.seed - b.seed;
    });

    // Generate knockout bracket from qualified players
    const knockoutMatches = generateKnockoutFromSwiss(sortedQualifiedPlayers);

    const nextMatches = [...tournament.matches, ...knockoutMatches];
    const countError = checkTournamentCollectionCounts({
      players: tournament.players,
      matches: nextMatches,
    });
    if (countError) {
      toast.error(`Cannot generate knockout bracket: schedule exceeds maximum of ${countError.max.toLocaleString()} ${countError.field === 'total' ? 'combined items' : countError.field}`);
      return;
    }

    const updated: Tournament = {
      ...tournament,
      matches: nextMatches,
      swissQualificationComplete: true,
    };

    updateTournament(updated);
    toast.success(`Knockout bracket generated with ${qualifiedPlayers.length} players`);
  };

  const advanceToKnockout = (tournamentId: string) => {
    const tournament = findTournament(tournamentId);
    if (!tournament || tournament.format !== 'group-knockout') return;

    // Check if group stage is complete
    const groupMatches = tournament.matches.filter((m) => m.bracket === 'group');
    if (!isGroupStageComplete(groupMatches)) {
      toast.error('Complete all group stage matches first');
      return;
    }

    if (tournament.groupStageComplete) {
      toast.info('Already advanced to knockout stage');
      return;
    }

    // Generate knockout bracket from group results
    const knockoutMatches = generateKnockoutFromGroups(
      tournament.players,
      groupMatches,
      tournament.formatConfig
    );

    const nextMatches = [...tournament.matches, ...knockoutMatches];
    const countError = checkTournamentCollectionCounts({
      players: tournament.players,
      matches: nextMatches,
    });
    if (countError) {
      toast.error(`Cannot generate knockout bracket: schedule exceeds maximum of ${countError.max.toLocaleString()} ${countError.field === 'total' ? 'combined items' : countError.field}`);
      return;
    }

    const updated: Tournament = {
      ...tournament,
      matches: nextMatches,
      groupStageComplete: true,
    };

    updateTournament(updated);
    toast.success('Knockout bracket generated');
  };

  return (
    <TournamentContext.Provider
      value={{
        tournaments,
        currentTournament,
        isLoading,
        createTournament,
        updateTournament,
        setCurrentTournament,
        startTournament,
        updateMatch,
        deleteTournament,
        overrideMatchPlayers,
        forceMatchWinner,
        advanceSwissRound,
        advanceSwissToKnockout,
        advanceToKnockout,
        applySyncedTournaments,
        reloadAccountTournaments,
      }}
    >
      {children}
    </TournamentContext.Provider>
  );
}

export function useTournament() {
  const context = useContext(TournamentContext);
  if (context === undefined) {
    throw new Error('useTournament must be used within TournamentProvider');
  }
  return context;
}
