'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { v4 as uuidv4 } from 'uuid';
import { toast } from 'sonner';
import { useTournament } from '@/contexts/TournamentContext';
import { PlayerForm } from '@/components/player/PlayerForm';
import { PlayerList } from '@/components/player/PlayerList';
import { Button } from '@/components/ui/Button';
import type { Player, TournamentFormat, TournamentFormatConfig } from '@/types/tournament';
import { cn } from '@/lib/utils';
import { loadVisiblePlayerLists, onSavedDataChange, savePlayerList } from '@/lib/storage';
import { useSync } from '@/components/sync/SyncProvider';
import {
  MAX_ADVANCE_PER_GROUP,
  MAX_GROUP_COUNT,
  MAX_NAME_LENGTH,
  MAX_PLAYER_LIST_PLAYERS,
  MAX_ROUND_ROBIN_PLAYERS,
  MAX_SWISS_CONFIGURED_ROUNDS,
  MAX_SWISS_WINS_TO_QUALIFY,
  MIN_ADVANCE_PER_GROUP,
  MIN_GROUP_COUNT,
  MIN_SWISS_CONFIGURED_ROUNDS,
  MIN_SWISS_WINS_TO_QUALIFY,
  checkProjectedScheduleSize,
  clampName,
  formatProjectedScheduleError,
  getMaxPlayersForFormat,
  isValidSwissConfiguredRounds,
  normalizeNameInput,
  sanitizeTournamentFormatConfig,
} from '@/lib/validators';
import type { PlayerList as SavedPlayerList } from '@/types/tournament';
import { useHydrated } from '@/hooks/useHydrated';

const FORMAT_OPTIONS: { value: TournamentFormat; label: string; description: string }[] = [
  {
    value: 'single-elimination',
    label: 'Single Elimination',
    description: 'One loss and you\'re out. Fast and simple.',
  },
  {
    value: 'double-elimination',
    label: 'Double Elimination',
    description: 'Two losses to be eliminated. Includes losers bracket.',
  },
  {
    value: 'round-robin',
    label: 'Round Robin',
    description: 'Everyone plays everyone. Best for smaller groups.',
  },
  {
    value: 'swiss',
    label: 'Swiss System',
    description: 'Players matched by similar records each round.',
  },
  {
    value: 'group-knockout',
    label: 'Group Stage + Knockout',
    description: 'Pool play followed by elimination bracket.',
  },
];

export default function NewTournamentPage() {
  const router = useRouter();
  const { createTournament, startTournament } = useTournament();
  const [name, setName] = useState('');
  const [players, setPlayers] = useState<Player[]>([]);
  const [format, setFormat] = useState<TournamentFormat>('double-elimination');
  const [formatConfig, setFormatConfig] = useState<TournamentFormatConfig>({});
  const [swissMode, setSwissMode] = useState<'fixed' | 'qualification'>('fixed');
  const hydrated = useHydrated();
  const { userId, isSessionPending } = useSync();
  const [savedPlayerLists, setSavedPlayerLists] = useState<SavedPlayerList[]>([]);
  const [draftOwner, setDraftOwner] = useState<string | null | undefined>(undefined);
  const [showSaveListModal, setShowSaveListModal] = useState(false);
  const [saveListModalOwner, setSaveListModalOwner] = useState<string | null | undefined>(undefined);
  const [listNameToSave, setListNameToSave] = useState('');
  const currentUserIdRef = useRef<string | null>(userId);
  const draftOwnerRef = useRef<string | null | undefined>(draftOwner);

  // Bind the draft to its initiating account once session resolves, and discard all
  // in-progress draft state and modals whenever the active account changes.
  if (hydrated && (draftOwner !== undefined ? draftOwner !== userId : !isSessionPending)) {
    const accountChanged = draftOwner !== undefined;
    setDraftOwner(userId);
    setSavedPlayerLists(loadVisiblePlayerLists(userId));
    if (accountChanged) {
      setName('');
      setPlayers([]);
      setFormat('double-elimination');
      setFormatConfig({});
      setSwissMode('fixed');
      setShowSaveListModal(false);
      setSaveListModalOwner(undefined);
      setListNameToSave('');
    }
  }

  useEffect(() => {
    currentUserIdRef.current = userId;
    draftOwnerRef.current = draftOwner;
  }, [userId, draftOwner]);

  // Cloud sync (signed-in users) can bring in lists from other devices, in this tab or another
  useEffect(() => {
    if (isSessionPending) return;
    return onSavedDataChange('player-lists', () => setSavedPlayerLists(loadVisiblePlayerLists(userId)), userId);
  }, [userId, isSessionPending]);

  // Calculate default config values based on player count
  const defaultSwissRounds = Math.min(
    MAX_SWISS_CONFIGURED_ROUNDS,
    Math.max(3, Math.ceil(Math.log2(players.length || 8)))
  );
  const defaultGroupCount = Math.min(4, Math.max(2, Math.floor(players.length / 3)));

  const handleAddPlayer = (player: Player) => {
    if (hasDraftAccountMismatch()) return false;
    const updatedPlayers = [
      ...players,
      { ...player, name: clampName(player.name), seed: players.length + 1 },
    ];
    setPlayers(updatedPlayers);
  };

  const handleUpdatePlayers = (updatedPlayers: Player[]) => {
    setPlayers(updatedPlayers);
  };

  const handleRemovePlayer = (id: string) => {
    const updatedPlayers = players
      .filter((p) => p.id !== id)
      .map((p, index) => ({ ...p, seed: index + 1 }));
    setPlayers(updatedPlayers);
  };

  const handleShuffle = () => {
    if (players.length < 2) {
      toast.error('Need at least 2 players to shuffle');
      return;
    }
    const shuffled = [...players]
      .sort(() => Math.random() - 0.5)
      .map((p, index) => ({ ...p, seed: index + 1 }));
    setPlayers(shuffled);
    toast.success('Players shuffled!');
  };

  const getMinPlayers = (): number => {
    switch (format) {
      case 'group-knockout':
        return 4;
      default:
        return 2;
    }
  };

  const buildFormatConfig = (): TournamentFormatConfig | undefined => {
    switch (format) {
      case 'swiss':
        if (swissMode === 'qualification') {
          return {
            winsToQualify: formatConfig.winsToQualify ?? 3,
            qualifyingPlayers: formatConfig.qualifyingPlayers ?? 8,
          };
        } else {
          return sanitizeTournamentFormatConfig('swiss', {
            numberOfRounds: formatConfig.numberOfRounds ?? defaultSwissRounds,
          });
        }
      case 'group-knockout':
        return {
          groupCount: formatConfig.groupCount ?? defaultGroupCount,
          advancePerGroup: formatConfig.advancePerGroup ?? 2,
          knockoutFormat: formatConfig.knockoutFormat || 'single-elimination',
        };
      default:
        return undefined;
    }
  };

  const activeConfig = buildFormatConfig();
  const maxPlayersForFormat = getMaxPlayersForFormat(format, activeConfig);
  const projectedScheduleError =
    players.length >= getMinPlayers()
      ? checkProjectedScheduleSize(format, players.length, activeConfig)
      : null;

  const validateBeforeCreate = (): boolean => {
    if (!normalizeNameInput(name)) {
      toast.error('Please enter a tournament name');
      return false;
    }
    const minPlayers = getMinPlayers();
    if (players.length < minPlayers) {
      toast.error(`Please add at least ${minPlayers} players for this format`);
      return false;
    }

    if (format === 'swiss' && swissMode === 'fixed') {
      const rounds = formatConfig.numberOfRounds ?? defaultSwissRounds;
      if (!isValidSwissConfiguredRounds(rounds)) {
        toast.error(
          `Number of rounds must be between ${MIN_SWISS_CONFIGURED_ROUNDS} and ${MAX_SWISS_CONFIGURED_ROUNDS}`
        );
        return false;
      }
    }

    // Validate Swiss qualification mode
    if (format === 'swiss' && swissMode === 'qualification') {
      const winsToQualify = formatConfig.winsToQualify ?? 3;
      if (
        !Number.isInteger(winsToQualify) ||
        winsToQualify < MIN_SWISS_WINS_TO_QUALIFY ||
        winsToQualify > MAX_SWISS_WINS_TO_QUALIFY
      ) {
        toast.error(
          `Wins to qualify must be between ${MIN_SWISS_WINS_TO_QUALIFY} and ${MAX_SWISS_WINS_TO_QUALIFY}`
        );
        return false;
      }
      const qualifyingPlayers = formatConfig.qualifyingPlayers ?? 8;
      if (qualifyingPlayers > players.length) {
        toast.error(`Cannot have ${qualifyingPlayers} qualifiers with only ${players.length} players`);
        return false;
      }
    }

    if (format === 'group-knockout') {
      const groupCount = formatConfig.groupCount ?? defaultGroupCount;
      if (!Number.isInteger(groupCount) || groupCount < MIN_GROUP_COUNT || groupCount > MAX_GROUP_COUNT) {
        toast.error(`Number of groups must be between ${MIN_GROUP_COUNT} and ${MAX_GROUP_COUNT}`);
        return false;
      }
      const advancePerGroup = formatConfig.advancePerGroup ?? 2;
      if (
        !Number.isInteger(advancePerGroup) ||
        advancePerGroup < MIN_ADVANCE_PER_GROUP ||
        advancePerGroup > MAX_ADVANCE_PER_GROUP
      ) {
        toast.error(
          `Players advancing per group must be between ${MIN_ADVANCE_PER_GROUP} and ${MAX_ADVANCE_PER_GROUP}`
        );
        return false;
      }
    }

    const config = buildFormatConfig();
    const scheduleError = checkProjectedScheduleSize(format, players.length, config);
    if (scheduleError) {
      toast.error(
        formatProjectedScheduleError(
          format,
          scheduleError,
          getMaxPlayersForFormat(format, config)
        )
      );
      return false;
    }

    return true;
  };

  const hasDraftAccountMismatch = () =>
    draftOwnerRef.current !== undefined && draftOwnerRef.current !== currentUserIdRef.current;

  const handleCreate = () => {
    if (hasDraftAccountMismatch()) return;
    if (!validateBeforeCreate()) return;

    const config = buildFormatConfig();
    const clampedPlayers = players.map((p) => ({ ...p, name: clampName(p.name) }));
    const tournament = createTournament(normalizeNameInput(name), clampedPlayers, format, config);
    router.push(`/tournament/${tournament.id}`);
  };

  const handleCreateAndStart = () => {
    if (hasDraftAccountMismatch()) return;
    if (!validateBeforeCreate()) return;

    const config = buildFormatConfig();
    const clampedPlayers = players.map((p) => ({ ...p, name: clampName(p.name) }));
    const tournament = createTournament(normalizeNameInput(name), clampedPlayers, format, config);
    startTournament(tournament.id);
    router.push(`/tournament/${tournament.id}`);
  };

  // Clear the other Swiss mode's settings when Swiss is picked or its mode changes
  const clearOtherSwissModeConfig = (mode: 'fixed' | 'qualification') => {
    setFormatConfig((prev) => {
      const next = { ...prev };
      if (mode === 'qualification') {
        // Clear fixed rounds config
        delete next.numberOfRounds;
      } else {
        // Clear qualification config
        delete next.winsToQualify;
        delete next.qualifyingPlayers;
      }
      return next;
    });
  };

  const handleFormatChange = (newFormat: TournamentFormat) => {
    if (newFormat === format) return;
    setFormat(newFormat);
    if (newFormat === 'swiss') clearOtherSwissModeConfig(swissMode);
  };

  const handleSwissModeChange = (mode: 'fixed' | 'qualification') => {
    if (mode === swissMode) return;
    setSwissMode(mode);
    clearOtherSwissModeConfig(mode);
  };

  const handleLoadPlayerList = (listId: string) => {
    if (hasDraftAccountMismatch()) return;
    const list = savedPlayerLists.find((l) => l.id === listId);
    if (list) {
      const loadedPlayers: Player[] = list.players.map((p, idx) => ({
        id: uuidv4(),
        name: clampName(p?.name),
        seed: idx + 1,
      }));
      setPlayers(loadedPlayers);
    }
  };

  const handleSaveAsList = () => {
    if (hasDraftAccountMismatch()) return;
    if (players.length === 0) {
      toast.error('Please add at least one player before saving');
      return;
    }
    if (players.length > MAX_PLAYER_LIST_PLAYERS) {
      toast.error(`Player lists support at most ${MAX_PLAYER_LIST_PLAYERS} players`);
      return;
    }
    setSaveListModalOwner(currentUserIdRef.current);
    setShowSaveListModal(true);
    setListNameToSave('');
  };

  const handleConfirmSaveList = () => {
    if (
      hasDraftAccountMismatch() ||
      saveListModalOwner === undefined ||
      saveListModalOwner !== currentUserIdRef.current
    ) {
      setShowSaveListModal(false);
      setSaveListModalOwner(undefined);
      setListNameToSave('');
      return;
    }
    const trimmedListName = normalizeNameInput(listNameToSave);
    if (!trimmedListName) {
      toast.error('Please enter a list name');
      return;
    }
    if (players.length > MAX_PLAYER_LIST_PLAYERS) {
      toast.error(`Player lists support at most ${MAX_PLAYER_LIST_PLAYERS} players`);
      return;
    }

    const now = new Date();
    const playerList: SavedPlayerList = {
      id: uuidv4(),
      name: trimmedListName,
      players: players.map((p) => ({ name: clampName(p.name) })),
      createdAt: now,
      updatedAt: now,
    };

    if (!savePlayerList(playerList, saveListModalOwner)) {
      toast.error('Could not save player list');
      return;
    }
    setSavedPlayerLists(loadVisiblePlayerLists(saveListModalOwner));
    setShowSaveListModal(false);
    setSaveListModalOwner(undefined);
    setListNameToSave('');
    toast.success('Player list saved successfully!');
  };

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-900">
      <main className="mx-auto max-w-4xl px-4 py-8">
        <h1 className="mb-8 text-4xl font-bold">Create New Tournament</h1>

        <div className="mb-8 rounded-lg border border-gray-200 bg-white p-6 dark:border-gray-700 dark:bg-gray-800">
          <label htmlFor="tournament-name" className="mb-2 block text-sm font-medium">
            Tournament Name
          </label>
          <input
            id="tournament-name"
            type="text"
            value={name}
            onChange={(e) => setName(clampName(e.target.value))}
            maxLength={MAX_NAME_LENGTH}
            placeholder="Enter tournament name"
            className={cn(
              'w-full rounded border border-gray-300 px-4 py-2',
              'dark:border-gray-600 dark:bg-gray-700'
            )}
          />
        </div>

        {/* Format Selector */}
        <div className="mb-8 rounded-lg border border-gray-200 bg-white p-6 dark:border-gray-700 dark:bg-gray-800">
          <h2 className="mb-4 text-2xl font-bold">Tournament Format</h2>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {FORMAT_OPTIONS.map((option) => (
              <button
                key={option.value}
                onClick={() => handleFormatChange(option.value)}
                aria-pressed={format === option.value}
                data-selected={format === option.value}
                className={cn(
                  'rounded-lg border-2 p-4 text-left transition-all',
                  format === option.value
                    ? 'border-green-500 bg-green-50 dark:border-green-400 dark:bg-green-900/20'
                    : 'border-gray-200 hover:border-gray-300 dark:border-gray-600 dark:hover:border-gray-500'
                )}
              >
                <div className="font-semibold">{option.label}</div>
                <div className="mt-1 text-xs text-gray-600 dark:text-gray-400">
                  {option.description}
                </div>
              </button>
            ))}
          </div>

          {/* Format-specific options */}
          {format === 'round-robin' && (
            <div className="mt-6 rounded-lg border border-gray-200 bg-gray-50 p-4 dark:border-gray-600 dark:bg-gray-700/50">
              <p className="text-sm text-gray-700 dark:text-gray-300">
                Supports up to {MAX_ROUND_ROBIN_PLAYERS} players.
                {players.length > MAX_ROUND_ROBIN_PLAYERS && (
                  <span className="text-red-600 dark:text-red-400">
                    {' '}• Too many players ({players.length}/{MAX_ROUND_ROBIN_PLAYERS})
                  </span>
                )}
              </p>
            </div>
          )}

          {format === 'swiss' && (
            <div className="mt-6 rounded-lg border border-gray-200 bg-gray-50 p-4 dark:border-gray-600 dark:bg-gray-700/50">
              <h3 className="mb-4 font-medium">Swiss Tournament Mode</h3>

              {/* Mode selector */}
              <div className="mb-4">
                <label className="mb-2 block text-sm font-medium">
                  Tournament Style
                </label>
                <div className="flex gap-2">
                  <button
                    onClick={() => handleSwissModeChange('fixed')}
                    className={cn(
                      'rounded-lg border-2 px-4 py-2 text-sm font-medium transition-all',
                      swissMode === 'fixed'
                        ? 'border-green-500 bg-green-50 text-green-700 dark:border-green-400 dark:bg-green-900/20 dark:text-green-300'
                        : 'border-gray-200 hover:border-gray-300 dark:border-gray-600 dark:hover:border-gray-500'
                    )}
                  >
                    Fixed Rounds
                  </button>
                  <button
                    onClick={() => handleSwissModeChange('qualification')}
                    className={cn(
                      'rounded-lg border-2 px-4 py-2 text-sm font-medium transition-all',
                      swissMode === 'qualification'
                        ? 'border-green-500 bg-green-50 text-green-700 dark:border-green-400 dark:bg-green-900/20 dark:text-green-300'
                        : 'border-gray-200 hover:border-gray-300 dark:border-gray-600 dark:hover:border-gray-500'
                    )}
                  >
                    Qualification Mode
                  </button>
                </div>
              </div>

              {swissMode === 'fixed' && (
                <div>
                  <label htmlFor="swiss-rounds" className="mb-2 block text-sm font-medium">
                    Number of Rounds
                  </label>
                  <input
                    id="swiss-rounds"
                    type="number"
                    min={MIN_SWISS_CONFIGURED_ROUNDS}
                    max={MAX_SWISS_CONFIGURED_ROUNDS}
                    value={formatConfig.numberOfRounds ?? defaultSwissRounds}
                    onChange={(e) => {
                      const raw = e.target.value.trim();
                      const parsed = raw === '' ? Number.NaN : Number(raw);
                      setFormatConfig({
                        ...formatConfig,
                        numberOfRounds: Number.isNaN(parsed) ? undefined : parsed,
                      });
                    }}
                    className={cn(
                      'w-32 rounded border border-gray-300 px-3 py-2',
                      'dark:border-gray-600 dark:bg-gray-700'
                    )}
                  />
                  <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                    Recommended: {defaultSwissRounds} rounds for {players.length || '?'} players
                  </p>
                </div>
              )}

              {swissMode === 'qualification' && (
                <div className="space-y-4">
                  <div>
                    <label htmlFor="swiss-wins-to-qualify" className="mb-2 block text-sm font-medium">
                      Wins to Qualify
                    </label>
                    <input
                      id="swiss-wins-to-qualify"
                      type="number"
                      min={MIN_SWISS_WINS_TO_QUALIFY}
                      max={MAX_SWISS_WINS_TO_QUALIFY}
                      value={formatConfig.winsToQualify ?? 3}
                      onChange={(e) => {
                        const raw = e.target.value.trim();
                        const parsed = raw === '' ? Number.NaN : Number(raw);
                        setFormatConfig({
                          ...formatConfig,
                          winsToQualify: Number.isNaN(parsed) ? undefined : parsed,
                        });
                      }}
                      className={cn(
                        'w-32 rounded border border-gray-300 px-3 py-2',
                        'dark:border-gray-600 dark:bg-gray-700'
                      )}
                    />
                    <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                      Players need this many wins to qualify for knockout
                    </p>
                  </div>

                  <div>
                    <label htmlFor="swiss-qualifiers" className="mb-2 block text-sm font-medium">
                      Number of Qualifiers
                    </label>
                    <select
                      id="swiss-qualifiers"
                      value={formatConfig.qualifyingPlayers || 8}
                      onChange={(e) =>
                        setFormatConfig({
                          ...formatConfig,
                          qualifyingPlayers: parseInt(e.target.value),
                        })
                      }
                      className={cn(
                        'w-32 rounded border border-gray-300 px-3 py-2',
                        'dark:border-gray-600 dark:bg-gray-700'
                      )}
                    >
                      <option value={4}>4</option>
                      <option value={8}>8</option>
                      <option value={12}>12</option>
                      <option value={16}>16</option>
                    </select>
                    <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                      Must be divisible by 4 for knockout bracket
                      {players.length > 0 && formatConfig.qualifyingPlayers && formatConfig.qualifyingPlayers > players.length && (
                        <span className="text-red-600 dark:text-red-400">
                          {' '}• Too many qualifiers for {players.length} players
                        </span>
                      )}
                    </p>
                  </div>

                  <div className="rounded-lg bg-blue-50 p-3 dark:bg-blue-900/20">
                    <p className="text-sm text-blue-800 dark:text-blue-200">
                      <strong>Qualification Mode:</strong> Rounds continue until {formatConfig.qualifyingPlayers || 8} players
                      have won {formatConfig.winsToQualify || 3} matches, then qualified players advance to single elimination.
                    </p>
                  </div>
                </div>
              )}
            </div>
          )}

          {format === 'group-knockout' && (
            <div className="mt-6 space-y-4 rounded-lg border border-gray-200 bg-gray-50 p-4 dark:border-gray-600 dark:bg-gray-700/50">
              <div>
                <label htmlFor="group-count" className="mb-2 block text-sm font-medium">
                  Number of Groups
                </label>
                <input
                  id="group-count"
                  type="number"
                  min={MIN_GROUP_COUNT}
                  max={MAX_GROUP_COUNT}
                  value={formatConfig.groupCount ?? defaultGroupCount}
                  onChange={(e) => {
                    const raw = e.target.value.trim();
                    const parsed = raw === '' ? Number.NaN : Number(raw);
                    setFormatConfig({
                      ...formatConfig,
                      groupCount: Number.isNaN(parsed) ? undefined : parsed,
                    });
                  }}
                  className={cn(
                    'w-32 rounded border border-gray-300 px-3 py-2',
                    'dark:border-gray-600 dark:bg-gray-700'
                  )}
                />
              </div>
              <div>
                <label htmlFor="advance-per-group" className="mb-2 block text-sm font-medium">
                  Players Advancing Per Group
                </label>
                <input
                  id="advance-per-group"
                  type="number"
                  min={MIN_ADVANCE_PER_GROUP}
                  max={MAX_ADVANCE_PER_GROUP}
                  value={formatConfig.advancePerGroup ?? 2}
                  onChange={(e) => {
                    const raw = e.target.value.trim();
                    const parsed = raw === '' ? Number.NaN : Number(raw);
                    setFormatConfig({
                      ...formatConfig,
                      advancePerGroup: Number.isNaN(parsed) ? undefined : parsed,
                    });
                  }}
                  className={cn(
                    'w-32 rounded border border-gray-300 px-3 py-2',
                    'dark:border-gray-600 dark:bg-gray-700'
                  )}
                />
              </div>
              <div>
                <label htmlFor="knockout-format" className="mb-2 block text-sm font-medium">
                  Knockout Format
                </label>
                <select
                  id="knockout-format"
                  value={formatConfig.knockoutFormat || 'single-elimination'}
                  onChange={(e) =>
                    setFormatConfig({
                      ...formatConfig,
                      knockoutFormat: e.target.value as 'single-elimination' | 'double-elimination',
                    })
                  }
                  className={cn(
                    'rounded border border-gray-300 px-3 py-2',
                    'dark:border-gray-600 dark:bg-gray-700'
                  )}
                >
                  <option value="single-elimination">Single Elimination</option>
                  <option value="double-elimination">Double Elimination</option>
                </select>
              </div>
              <p className="text-sm text-gray-700 dark:text-gray-300">
                Supports up to {maxPlayersForFormat} players with {activeConfig?.groupCount ?? defaultGroupCount} groups.
                {projectedScheduleError && (
                  <span className="text-red-600 dark:text-red-400">
                    {' '}• Too many players ({players.length}/{maxPlayersForFormat})
                  </span>
                )}
              </p>
            </div>
          )}

          {projectedScheduleError && format !== 'round-robin' && (
            <p role="alert" className="mt-4 text-sm text-red-600 dark:text-red-400">
              {projectedScheduleError.reason === 'players'
                ? `Roster exceeds the ${projectedScheduleError.maxPlayers.toLocaleString()}-player limit (${players.length.toLocaleString()} players selected).`
                : `Projected schedule (${projectedScheduleError.projected.matches.toLocaleString()} matches, ${projectedScheduleError.projected.totalItems.toLocaleString()} total items) exceeds the ${projectedScheduleError.maxMatches.toLocaleString()}-match / ${projectedScheduleError.maxTotalItems.toLocaleString()}-item limit.`}
            </p>
          )}
        </div>

        <div className="mb-8 rounded-lg border border-gray-200 bg-white p-6 dark:border-gray-700 dark:bg-gray-800">
          <div className="mb-4 flex items-center justify-between">
            <div>
              <h2 className="text-2xl font-bold">Players</h2>
              <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">
                Add players and drag to reorder for seeding
              </p>
            </div>
            <div className="flex items-center gap-2">
              {players.length >= 2 && (
                <Button
                  onClick={handleShuffle}
                  variant="secondary"
                  size="sm"
                  title="Randomize player order"
                >
                  <svg
                    className="mr-1 h-4 w-4"
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"
                    />
                  </svg>
                  Shuffle
                </Button>
              )}
              {savedPlayerLists.length > 0 && (
                <select
                  onChange={(e) => {
                    if (e.target.value) {
                      handleLoadPlayerList(e.target.value);
                      e.target.value = '';
                    }
                  }}
                  className={cn(
                    'rounded border border-gray-300 px-3 py-2 text-sm',
                    'dark:border-gray-600 dark:bg-gray-700'
                  )}
                  defaultValue=""
                >
                  <option value="">Load saved list...</option>
                  {savedPlayerLists.map((list) => (
                    <option key={list.id} value={list.id}>
                      {list.name} ({list.players.length} players)
                    </option>
                  ))}
                </select>
              )}
              {players.length > 0 && (
                <button
                  onClick={handleSaveAsList}
                  className={cn(
                    'rounded px-4 py-2 text-sm font-medium',
                    'border border-gray-300 bg-white hover:bg-gray-50',
                    'dark:border-gray-600 dark:bg-gray-700 dark:hover:bg-gray-600'
                  )}
                >
                  Save as List
                </button>
              )}
            </div>
          </div>
          <PlayerForm key={userId ? `user:${userId}` : 'guest'} onAdd={handleAddPlayer} />
          <div className="mt-6">
            <PlayerList
              players={players}
              onUpdate={handleUpdatePlayers}
              onRemove={handleRemovePlayer}
            />
          </div>
        </div>

        {showSaveListModal && saveListModalOwner === userId && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
            <div className="rounded-lg border border-gray-200 bg-white p-6 dark:border-gray-700 dark:bg-gray-800">
              <h3 className="mb-4 text-xl font-bold">Save Player List</h3>
              <label htmlFor="list-name" className="mb-2 block text-sm font-medium">
                List Name
              </label>
              <input
                id="list-name"
                type="text"
                value={listNameToSave}
                onChange={(e) => setListNameToSave(clampName(e.target.value))}
                maxLength={MAX_NAME_LENGTH}
                placeholder="Enter list name"
                className={cn(
                  'mb-4 w-full rounded border border-gray-300 px-4 py-2',
                  'dark:border-gray-600 dark:bg-gray-700'
                )}
                autoFocus
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    handleConfirmSaveList();
                  } else if (e.key === 'Escape') {
                    setShowSaveListModal(false);
                    setSaveListModalOwner(undefined);
                  }
                }}
              />
              <div className="flex gap-2">
                <button
                  onClick={handleConfirmSaveList}
                  className={cn(
                    'rounded px-4 py-2 font-medium text-white',
                    'bg-green-600 hover:bg-green-700',
                    'dark:bg-green-700 dark:hover:bg-green-600'
                  )}
                >
                  Save
                </button>
                <button
                  onClick={() => {
                    setShowSaveListModal(false);
                    setSaveListModalOwner(undefined);
                  }}
                  className={cn(
                    'rounded px-4 py-2 font-medium',
                    'border border-gray-300 bg-white hover:bg-gray-50',
                    'dark:border-gray-600 dark:bg-gray-700 dark:hover:bg-gray-600'
                  )}
                >
                  Cancel
                </button>
              </div>
            </div>
          </div>
        )}

        <div className="flex gap-4">
          <button
            onClick={handleCreate}
            className={cn(
              'rounded-lg px-6 py-3 font-medium',
              'border-2 border-gray-300 bg-white hover:bg-gray-50',
              'dark:border-gray-600 dark:bg-gray-700 dark:hover:bg-gray-600'
            )}
          >
            Save Draft
          </button>
          <button
            onClick={handleCreateAndStart}
            className={cn(
              'rounded-lg px-6 py-3 font-medium text-white',
              'bg-green-600 hover:bg-green-700',
              'dark:bg-green-700 dark:hover:bg-green-600'
            )}
          >
            Create & Start Tournament
          </button>
        </div>
      </main>
    </div>
  );
}
