import { z } from 'zod';
import type { BracketType, Match, Tournament, PlayerList, TournamentFormat, TournamentFormatConfig } from '@/types/tournament';

/** Maximum length (UTF-16 code units) for tournament, player, and player-list names. */
export const MAX_NAME_LENGTH = 200;

/**
 * Clamp a name to `maxLength` UTF-16 code units without leaving a trailing lone
 * high surrogate when avoidable, and never returning an empty string for a
 * non-empty input.
 */
export function clampName(name: string, maxLength: number = MAX_NAME_LENGTH): string {
  if (typeof name !== 'string') return '';
  const limit = Number.isFinite(maxLength) ? Math.max(1, Math.trunc(maxLength)) : MAX_NAME_LENGTH;
  if (name.length <= limit) return name;
  let end = limit;
  while (end > 0) {
    const code = name.charCodeAt(end - 1);
    if (code < 0xd800 || code > 0xdbff) break;
    end--;
  }
  return end > 0 ? name.slice(0, end) : name.slice(0, limit);
}

/** Trim user-supplied name input and clamp it to `maxLength` UTF-16 code units. */
export function normalizeNameInput(name: string, maxLength: number = MAX_NAME_LENGTH): string {
  if (typeof name !== 'string') return '';
  return clampName(name.trim(), maxLength).trimEnd();
}

/**
 * Return a copy of a tournament or player-list record with its top-level `name`
 * and any `players[i].name` values clamped to `MAX_NAME_LENGTH`. Returns `data`
 * unchanged when no name exceeds the cap.
 */
export function clampRecordNames<T>(data: T): T {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const record = data as Record<string, unknown>;
  let changed = false;

  let nextName = record.name;
  if (typeof record.name === 'string') {
    const clamped = clampName(record.name);
    if (clamped !== record.name) {
      nextName = clamped;
      changed = true;
    }
  }

  let nextPlayers = record.players;
  if (Array.isArray(record.players)) {
    let playersChanged = false;
    const mappedPlayers = record.players.map((player) => {
      if (
        player &&
        typeof player === 'object' &&
        !Array.isArray(player) &&
        typeof (player as { name?: unknown }).name === 'string'
      ) {
        const rawName = (player as { name: string }).name;
        const clamped = clampName(rawName);
        if (clamped !== rawName) {
          playersChanged = true;
          return { ...player, name: clamped };
        }
      }
      return player;
    });
    if (playersChanged) {
      nextPlayers = mappedPlayers;
      changed = true;
    }
  }

  if (!changed) return data;
  return {
    ...record,
    ...('name' in record ? { name: nextName } : {}),
    ...('players' in record ? { players: nextPlayers } : {}),
  } as T;
}

/** Hard upper bound on any match round across all tournament formats. */
export const MAX_MATCH_ROUND = 256;
/** Hard upper bound on elimination winners-bracket rounds (supports up to 2^16 = 65,536 players). */
export const MAX_ELIMINATION_WINNERS_ROUNDS = 16;
/** Hard upper bound on double-elimination losers-bracket rounds ((winners - 1) * 2). */
export const MAX_ELIMINATION_LOSERS_ROUNDS = (MAX_ELIMINATION_WINNERS_ROUNDS - 1) * 2;
/** Grand finals has at most two matches (initial final plus optional bracket reset). */
export const MAX_GRAND_FINALS_ROUNDS = 2;
/** Minimum configured Swiss fixed-round count in the creation UI. */
export const MIN_SWISS_CONFIGURED_ROUNDS = 2;
/** Maximum configured Swiss fixed-round count shared between creation UI and validation. */
export const MAX_SWISS_CONFIGURED_ROUNDS = 10;
/** Minimum configured Swiss wins-to-qualify in the creation UI. */
export const MIN_SWISS_WINS_TO_QUALIFY = 2;
/** Maximum configured Swiss wins-to-qualify in the creation UI. */
export const MAX_SWISS_WINS_TO_QUALIFY = 10;
/** Minimum configured group count for group-knockout in the creation UI. */
export const MIN_GROUP_COUNT = 2;
/** Maximum configured group count for group-knockout in the creation UI. */
export const MAX_GROUP_COUNT = 8;
/** Minimum advancing players per group for group-knockout in the creation UI. */
export const MIN_ADVANCE_PER_GROUP = 1;
/** Maximum advancing players per group for group-knockout in the creation UI. */
export const MAX_ADVANCE_PER_GROUP = 4;

/**
 * Maximum players allowed when creating or generating a new round-robin schedule.
 * 64 players produce 63 rounds (<= MAX_MATCH_ROUND) and 2,016 matches,
 * staying well within the sync body limit so max-size schedules sync and share.
 */
export const MAX_ROUND_ROBIN_PLAYERS = 64;
/** Maximum rounds emitted for a new round-robin schedule (64 players -> 63 rounds). */
export const MAX_ROUND_ROBIN_ROUNDS = MAX_ROUND_ROBIN_PLAYERS - 1;
/** Upper bound on player count for reading previously saved larger round-robin schedules. */
export const MAX_LEGACY_ROUND_ROBIN_PLAYERS = 512;
/** Upper bound on match rounds for reading previously saved larger round-robin schedules. */
export const MAX_LEGACY_ROUND_ROBIN_ROUNDS = MAX_LEGACY_ROUND_ROBIN_PLAYERS - 1;
const MAX_LEGACY_ROUND_ROBIN_MATCHES = Math.floor(
  (MAX_LEGACY_ROUND_ROBIN_PLAYERS * (MAX_LEGACY_ROUND_ROBIN_PLAYERS - 1)) / 2
);

/** Per-collection and combined item limits for tournament and player-list validation. */
export const MAX_TOURNAMENT_PLAYERS = 1024;
export const MAX_TOURNAMENT_MATCHES = 6000;
export const MAX_TOURNAMENT_TOTAL_ITEMS = 6500;
export const MAX_PLAYER_LIST_PLAYERS = 1024;

export interface CollectionCountLimits {
  maxPlayers: number;
  maxMatches: number;
  maxTotalItems: number;
}

export const DEFAULT_TOURNAMENT_COLLECTION_LIMITS: CollectionCountLimits = {
  maxPlayers: MAX_TOURNAMENT_PLAYERS,
  maxMatches: MAX_TOURNAMENT_MATCHES,
  maxTotalItems: MAX_TOURNAMENT_TOTAL_ITEMS,
};

export interface CollectionCountError {
  field: 'players' | 'matches' | 'total';
  count: number;
  max: number;
}

export interface ProjectedScheduleSize {
  players: number;
  matches: number;
  totalItems: number;
}

export interface ProjectedScheduleError {
  reason: 'players' | 'matches' | 'total';
  projected: ProjectedScheduleSize;
  maxPlayers: number;
  maxMatches: number;
  maxTotalItems: number;
}

function nextPowerOf2(n: number): number {
  if (n <= 1) return 2;
  return 2 ** Math.ceil(Math.log2(n));
}

/**
 * Project the worst-case schedule size (players, matches, and combined items)
 * that a tournament with `format`, `playerCount`, and `formatConfig` will
 * generate through completion (including later knockout or Swiss rounds).
 */
export function getProjectedScheduleSize(
  format: TournamentFormat,
  playerCount: number,
  formatConfig?: TournamentFormatConfig
): ProjectedScheduleSize {
  const players = Number.isFinite(playerCount) ? Math.max(0, Math.trunc(playerCount)) : 0;
  if (players < 2) {
    return { players, matches: 0, totalItems: players };
  }

  let matches = 0;
  switch (format) {
    case 'single-elimination':
      matches = nextPowerOf2(players) - 1;
      break;

    case 'double-elimination':
      matches = 2 * nextPowerOf2(players) - 1;
      break;

    case 'round-robin':
      matches = Math.floor((players * (players - 1)) / 2);
      break;

    case 'swiss': {
      if (formatConfig?.winsToQualify !== undefined) {
        const winsToQualify =
          Number.isFinite(formatConfig.winsToQualify) && formatConfig.winsToQualify >= 1
            ? Math.trunc(formatConfig.winsToQualify)
            : 3;
        const configuredQualifiers = formatConfig.qualifyingPlayers;
        const targetQualifiers = Math.min(
          players,
          configuredQualifiers !== undefined &&
            Number.isFinite(configuredQualifiers) &&
            configuredQualifiers >= 1
            ? Math.trunc(configuredQualifiers)
            : 8
        );
        const remaining = Math.max(0, players - (targetQualifiers - 1));
        // Every Swiss match (played or bye) awards one win to a non-qualified player.
        // Before the final qualification round, at most (targetQualifiers - 1) players
        // have winsToQualify wins and the rest have at most (winsToQualify - 1).
        const swissMatches =
          players * (winsToQualify - 1) +
          (targetQualifiers - 1) +
          Math.ceil(remaining / 2);
        const maxQualified = Math.min(players, targetQualifiers - 1 + Math.ceil(remaining / 2));
        const knockoutMatches = maxQualified >= 2 ? nextPowerOf2(maxQualified) - 1 : 0;
        matches = swissMatches + knockoutMatches;
      } else {
        const totalRounds = getSwissFixedMaxRounds(players, formatConfig);
        matches = totalRounds * Math.ceil(players / 2);
      }
      break;
    }

    case 'group-knockout': {
      const configuredGroups = formatConfig?.groupCount;
      const groupCount =
        configuredGroups !== undefined &&
        Number.isFinite(configuredGroups) &&
        configuredGroups >= 1
          ? Math.trunc(configuredGroups)
          : Math.min(4, Math.max(1, Math.floor(players / 2)));
      const configuredAdvance = formatConfig?.advancePerGroup;
      const advancePerGroup =
        configuredAdvance !== undefined &&
        Number.isFinite(configuredAdvance) &&
        configuredAdvance >= 1
          ? Math.trunc(configuredAdvance)
          : 2;
      const knockoutFormat = formatConfig?.knockoutFormat ?? 'single-elimination';

      const baseSize = Math.floor(players / groupCount);
      const remainder = players % groupCount;
      const bigSize = baseSize + 1;
      const groupMatches =
        remainder * Math.floor((bigSize * (bigSize - 1)) / 2) +
        (groupCount - remainder) * Math.floor((baseSize * (baseSize - 1)) / 2);

      const advancingPlayers =
        remainder * (bigSize >= 2 ? Math.min(bigSize, advancePerGroup) : 0) +
        (groupCount - remainder) * (baseSize >= 2 ? Math.min(baseSize, advancePerGroup) : 0);

      let knockoutMatches = 0;
      if (advancingPlayers >= 1) {
        const bracketSize = nextPowerOf2(advancingPlayers);
        knockoutMatches =
          knockoutFormat === 'double-elimination' ? 2 * bracketSize - 1 : bracketSize - 1;
      }
      matches = groupMatches + knockoutMatches;
      break;
    }
  }

  return { players, matches, totalItems: players + matches };
}

/**
 * Validate whether the projected schedule for `format`, `playerCount`, and
 * `formatConfig` fits within the tournament player, match, and total item limits.
 */
export function checkProjectedScheduleSize(
  format: TournamentFormat,
  playerCount: number,
  formatConfig?: TournamentFormatConfig,
  limits: CollectionCountLimits = DEFAULT_TOURNAMENT_COLLECTION_LIMITS
): ProjectedScheduleError | null {
  const maxPlayers =
    format === 'round-robin'
      ? Math.min(limits.maxPlayers, MAX_ROUND_ROBIN_PLAYERS)
      : limits.maxPlayers;
  const projected = getProjectedScheduleSize(format, playerCount, formatConfig);

  if (projected.players > maxPlayers) {
    return {
      reason: 'players',
      projected,
      maxPlayers,
      maxMatches: limits.maxMatches,
      maxTotalItems: limits.maxTotalItems,
    };
  }
  if (projected.matches > limits.maxMatches) {
    return {
      reason: 'matches',
      projected,
      maxPlayers,
      maxMatches: limits.maxMatches,
      maxTotalItems: limits.maxTotalItems,
    };
  }
  if (projected.totalItems > limits.maxTotalItems) {
    return {
      reason: 'total',
      projected,
      maxPlayers,
      maxMatches: limits.maxMatches,
      maxTotalItems: limits.maxTotalItems,
    };
  }
  return null;
}

/**
 * Largest player count whose projected schedule for `format` and `formatConfig`
 * fits within the tournament collection limits.
 */
export function getMaxPlayersForFormat(
  format: TournamentFormat,
  formatConfig?: TournamentFormatConfig,
  limits: CollectionCountLimits = DEFAULT_TOURNAMENT_COLLECTION_LIMITS
): number {
  const upperBound =
    format === 'round-robin'
      ? Math.min(limits.maxPlayers, MAX_ROUND_ROBIN_PLAYERS)
      : limits.maxPlayers;
  let maxAllowed = 0;
  for (let count = 2; count <= upperBound; count++) {
    if (!checkProjectedScheduleSize(format, count, formatConfig, limits)) {
      maxAllowed = count;
    } else if (format !== 'group-knockout' || formatConfig?.groupCount !== undefined) {
      break;
    }
  }
  return maxAllowed;
}

export function formatProjectedScheduleError(
  format: TournamentFormat,
  error: ProjectedScheduleError,
  maxAllowedPlayers?: number
): string {
  if (error.reason === 'players') {
    return format === 'round-robin'
      ? `Round robin supports at most ${error.maxPlayers} players`
      : `Tournaments support at most ${error.maxPlayers} players`;
  }
  const suffix =
    maxAllowedPlayers !== undefined && maxAllowedPlayers > 0
      ? ` Use at most ${maxAllowedPlayers} players or adjust format settings.`
      : ' Reduce the number of players or adjust format settings.';
  return (
    `This schedule projects ${error.projected.matches.toLocaleString()} matches ` +
    `(${error.projected.totalItems.toLocaleString()} total items), exceeding the limit of ` +
    `${error.maxMatches.toLocaleString()} matches and ${error.maxTotalItems.toLocaleString()} combined items.` +
    suffix
  );
}

/** Whether a player count is within the allowed range for a new round-robin tournament. */
export function isValidRoundRobinPlayerCount(playerCount: number): boolean {
  return (
    Number.isInteger(playerCount) &&
    playerCount >= 2 &&
    playerCount <= MAX_ROUND_ROBIN_PLAYERS
  );
}

/** Whether a configured Swiss fixed-round count is within the creation UI's allowed range. */
export function isValidSwissConfiguredRounds(rounds: number): boolean {
  return (
    Number.isInteger(rounds) &&
    rounds >= MIN_SWISS_CONFIGURED_ROUNDS &&
    rounds <= MAX_SWISS_CONFIGURED_ROUNDS
  );
}

/**
 * Maximum reachable round for a fixed-round Swiss tournament, matching
 * progression in TournamentContext (`formatConfig.numberOfRounds` when set,
 * otherwise `ceil(log2(max(2, playerCount)))`), capped at MAX_MATCH_ROUND.
 */
export function getSwissFixedMaxRounds(
  playerCount: number,
  formatConfig?: TournamentFormatConfig
): number {
  const configured = formatConfig?.numberOfRounds;
  const totalRounds =
    configured !== undefined && Number.isFinite(configured) && configured >= 1
      ? Math.trunc(configured)
      : Math.ceil(Math.log2(Math.max(2, playerCount)));
  return Math.min(MAX_MATCH_ROUND, Math.max(1, totalRounds));
}

function getSwissReachedRound(
  currentSwissRound?: number,
  matches?: readonly Pick<Match, 'bracket' | 'round'>[]
): number {
  let maxRound =
    typeof currentSwissRound === 'number' &&
    Number.isInteger(currentSwissRound) &&
    currentSwissRound >= 1
      ? currentSwissRound
      : 0;
  if (matches) {
    for (const match of matches) {
      if (match.bracket === 'swiss' && Number.isInteger(match.round) && match.round > maxRound) {
        maxRound = match.round;
      }
    }
  }
  return maxRound;
}

function getSwissReachedRoundFromRaw(record: Record<string, unknown>): number {
  let maxRound = 0;
  const current = record.currentSwissRound;
  if (typeof current === 'number' && Number.isInteger(current) && current >= 1) {
    maxRound = Math.max(maxRound, current);
  }
  if (Array.isArray(record.matches)) {
    for (const match of record.matches) {
      if (
        match &&
        typeof match === 'object' &&
        !Array.isArray(match) &&
        (match as { bracket?: unknown }).bracket === 'swiss'
      ) {
        const round = (match as { round?: unknown }).round;
        if (typeof round === 'number' && Number.isInteger(round) && round >= 1) {
          maxRound = Math.max(maxRound, round);
        }
      }
    }
  }
  return maxRound;
}

/**
 * Clamp Swiss fixed-round configuration before saving so new tournaments cannot persist
 * values outside the validated cap, while keeping already-progressed legacy Swiss events
 * intact when play has already gone past the shared cap.
 */
export function sanitizeTournamentFormatConfig(
  format: TournamentFormat,
  formatConfig?: TournamentFormatConfig,
  context?: {
    currentSwissRound?: number;
    matches?: readonly Pick<Match, 'bracket' | 'round'>[];
  }
): TournamentFormatConfig | undefined {
  if (!formatConfig) return undefined;
  if (format !== 'swiss' || formatConfig.numberOfRounds === undefined) return formatConfig;
  const rounded = Number.isFinite(formatConfig.numberOfRounds)
    ? Math.trunc(formatConfig.numberOfRounds)
    : 1;
  const progressedRound =
    formatConfig.winsToQualify === undefined && context
      ? getSwissReachedRound(context.currentSwissRound, context.matches)
      : 0;
  const upperBound =
    progressedRound > MAX_SWISS_CONFIGURED_ROUNDS
      ? MAX_MATCH_ROUND
      : MAX_SWISS_CONFIGURED_ROUNDS;
  const clamped = Math.min(upperBound, Math.max(1, rounded));
  if (clamped === formatConfig.numberOfRounds) return formatConfig;
  return { ...formatConfig, numberOfRounds: clamped };
}

export function getEliminationMaxRounds(playerCount: number): {
  winners: number;
  losers: number;
  grandFinals: number;
} {
  const winners = Math.min(
    MAX_ELIMINATION_WINNERS_ROUNDS,
    Math.max(1, Math.ceil(Math.log2(Math.max(2, playerCount))))
  );
  const losers = Math.min(MAX_ELIMINATION_LOSERS_ROUNDS, Math.max(1, (winners - 1) * 2));
  return { winners, losers, grandFinals: MAX_GRAND_FINALS_ROUNDS };
}

export function getSwissQualificationMaxRounds(
  playerCount: number,
  formatConfig: TournamentFormatConfig
): number {
  const effectivePlayers = Math.max(1, playerCount);
  const winsToQualify = Math.max(1, formatConfig.winsToQualify ?? 1);
  const targetQualifiers =
    formatConfig.qualifyingPlayers !== undefined
      ? Math.min(effectivePlayers, Math.max(1, formatConfig.qualifyingPlayers))
      : effectivePlayers;

  // Round 1 awards ceil(N / 2) wins; each subsequent non-empty round awards at least 1 win
  // (from a played match or a bye) to a player below winsToQualify. Before the final non-empty
  // round starts, at most (targetQualifiers - 1) players have winsToQualify wins and the rest
  // have at most (winsToQualify - 1). Allow +1 for a terminal round when no pairings remain.
  const maxWinsBeforeFinalRound = effectivePlayers * (winsToQualify - 1) + (targetQualifiers - 1);
  const firstRoundWins = Math.ceil(effectivePlayers / 2);
  const maxRounds = maxWinsBeforeFinalRound - firstRoundWins + 3;
  return Math.min(MAX_MATCH_ROUND, Math.max(1, maxRounds));
}

export function getMaxRoundForMatch(
  format: TournamentFormat,
  bracket: BracketType,
  playerCount: number,
  formatConfig?: TournamentFormatConfig,
  options?: { allowLegacyRoundRobin?: boolean }
): number | null {
  const elim = getEliminationMaxRounds(playerCount);

  switch (format) {
    case 'single-elimination':
      return bracket === 'winners' ? elim.winners : null;

    case 'double-elimination':
      if (bracket === 'winners') return elim.winners;
      if (bracket === 'losers') return elim.losers;
      if (bracket === 'grand-finals') return elim.grandFinals;
      return null;

    case 'round-robin': {
      if (bracket !== 'round-robin') return null;
      const rrRounds = playerCount % 2 === 1 ? playerCount : playerCount - 1;
      const ceiling = options?.allowLegacyRoundRobin
        ? MAX_LEGACY_ROUND_ROBIN_ROUNDS
        : MAX_MATCH_ROUND;
      return Math.min(ceiling, Math.max(1, rrRounds));
    }

    case 'swiss': {
      if (bracket === 'winners') return elim.winners;
      if (bracket !== 'swiss') return null;
      if (formatConfig?.winsToQualify !== undefined) {
        return getSwissQualificationMaxRounds(playerCount, formatConfig);
      }
      return getSwissFixedMaxRounds(playerCount, formatConfig);
    }

    case 'group-knockout':
      if (bracket === 'group') return Math.min(MAX_MATCH_ROUND, Math.max(1, playerCount));
      if (bracket === 'winners') return elim.winners;
      if (bracket === 'losers') return elim.losers;
      if (bracket === 'grand-finals') return elim.grandFinals;
      return null;
  }
}

function inferFormatFromMatches(matches: readonly unknown[]): TournamentFormat {
  let hasLosersOrGrandFinals = false;
  let hasSwiss = false;
  let hasGroup = false;

  for (const match of matches) {
    if (!match || typeof match !== 'object') continue;
    const bracket = (match as { bracket?: unknown }).bracket;
    if (bracket === 'round-robin') return 'round-robin';
    if (bracket === 'swiss') hasSwiss = true;
    else if (bracket === 'group') hasGroup = true;
    else if (bracket === 'losers' || bracket === 'grand-finals') hasLosersOrGrandFinals = true;
  }

  if (hasSwiss) return 'swiss';
  if (hasGroup) return 'group-knockout';
  if (hasLosersOrGrandFinals) return 'double-elimination';
  if (matches.length > 0) return 'single-elimination';
  return 'double-elimination';
}

/**
 * O(1) collection-count pre-check on raw parsed tournament data before nested
 * element validation runs.
 */
export function checkTournamentCollectionCounts(
  data: unknown,
  limits: CollectionCountLimits = DEFAULT_TOURNAMENT_COLLECTION_LIMITS
): CollectionCountError | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const record = data as { players?: unknown; matches?: unknown };
  const playerCount = Array.isArray(record.players) ? record.players.length : 0;
  if (playerCount > limits.maxPlayers) {
    return { field: 'players', count: playerCount, max: limits.maxPlayers };
  }
  const matchCount = Array.isArray(record.matches) ? record.matches.length : 0;
  if (matchCount > limits.maxMatches) {
    return { field: 'matches', count: matchCount, max: limits.maxMatches };
  }
  const totalItems = playerCount + matchCount;
  if (totalItems > limits.maxTotalItems) {
    return { field: 'total', count: totalItems, max: limits.maxTotalItems };
  }
  return null;
}

/**
 * O(1) collection-count pre-check on raw parsed player-list data before nested
 * element validation runs.
 */
export function checkPlayerListCollectionCounts(
  data: unknown,
  maxPlayers: number = MAX_PLAYER_LIST_PLAYERS
): CollectionCountError | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const record = data as { players?: unknown };
  const playerCount = Array.isArray(record.players) ? record.players.length : 0;
  if (playerCount > maxPlayers) {
    return { field: 'players', count: playerCount, max: maxPlayers };
  }
  return null;
}

export function checkSyncCollectionCounts(
  collection: 'tournaments' | 'player-lists',
  data: unknown
): CollectionCountError | null {
  return collection === 'tournaments'
    ? checkTournamentCollectionCounts(data)
    : checkPlayerListCollectionCounts(data);
}

function isLegacyRoundRobinRecord(record: { format?: unknown; matches?: unknown }): boolean {
  if (record.format === 'round-robin') return true;
  if (record.format) return false;
  if (!Array.isArray(record.matches) || record.matches.length === 0) return false;
  // Every match in a valid round-robin tournament has bracket === 'round-robin', so
  // checking matches[0] stays O(1) while matching migrateTournament's format inference
  // for all valid legacy no-format round-robin schedules.
  const first = record.matches[0];
  return (
    Boolean(first) &&
    typeof first === 'object' &&
    !Array.isArray(first) &&
    (first as { bracket?: unknown }).bracket === 'round-robin'
  );
}

function storedTournamentLimitsFor(data: unknown): CollectionCountLimits {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return DEFAULT_TOURNAMENT_COLLECTION_LIMITS;
  }
  const record = data as { format?: unknown; players?: unknown; matches?: unknown };
  const playerCount = Array.isArray(record.players) ? record.players.length : 0;
  if (
    playerCount > MAX_ROUND_ROBIN_PLAYERS &&
    playerCount <= MAX_LEGACY_ROUND_ROBIN_PLAYERS &&
    isLegacyRoundRobinRecord(record)
  ) {
    const maxMatches = Math.max(
      MAX_TOURNAMENT_MATCHES,
      Math.floor((playerCount * (playerCount - 1)) / 2)
    );
    return {
      maxPlayers: MAX_TOURNAMENT_PLAYERS,
      maxMatches,
      maxTotalItems: Math.max(MAX_TOURNAMENT_TOTAL_ITEMS, playerCount + maxMatches),
    };
  }
  return DEFAULT_TOURNAMENT_COLLECTION_LIMITS;
}

/**
 * Array schema that checks length before inspecting any element and stops at
 * the first invalid item so error collection remains bounded.
 */
function boundedArray<T extends z.ZodType>(
  elementSchema: T,
  maxLength: number
): z.ZodType<z.output<T>[]> {
  return z.unknown().transform((val, ctx) => {
    if (!Array.isArray(val)) {
      ctx.addIssue({
        code: 'custom',
        message: 'Expected array',
      });
      return z.NEVER;
    }
    if (val.length > maxLength) {
      ctx.addIssue({
        code: 'custom',
        message: `Collection exceeds maximum of ${maxLength} items`,
      });
      return z.NEVER;
    }
    const parsed: z.output<T>[] = [];
    for (let i = 0; i < val.length; i++) {
      const result = elementSchema.safeParse(val[i]);
      if (!result.success) {
        const firstIssue = result.error.issues[0];
        ctx.addIssue({
          code: 'custom',
          path: [i, ...(firstIssue?.path ?? [])],
          message: firstIssue?.message ?? 'Invalid item',
        });
        return z.NEVER;
      }
      parsed.push(result.data);
    }
    return parsed;
  });
}

const NameSchema = z.string().min(1).transform((name) => clampName(name));

export const PlayerSchema = z.object({
  id: z.string(),
  name: NameSchema,
  seed: z.number().int().positive(),
  wins: z.number().int().nonnegative().optional(),
  losses: z.number().int().nonnegative().optional(),
  groupId: z.string().optional(),
});

function createMatchSchema(maxRound: number) {
  return z.object({
    id: z.string(),
    bracket: z.enum(['winners', 'losers', 'grand-finals', 'round-robin', 'swiss', 'group']),
    round: z.number().int().min(1).max(maxRound),
    position: z.number().int().positive(),
    player1Id: z.string().nullable(),
    player2Id: z.string().nullable(),
    player1Score: z.number().int().nonnegative().nullable(),
    player2Score: z.number().int().nonnegative().nullable(),
    winnerId: z.string().nullable(),
    isBye: z.boolean(),
    isForfeited: z.boolean().optional(),
    notes: z.string().optional(),
    nextMatchId: z.string().nullable(),
    nextMatchPosition: z.number().int().positive().nullable(),
    loserNextMatchId: z.string().nullable(),
    loserNextMatchPosition: z.number().int().positive().nullable(),
    groupId: z.string().optional(),
  });
}

export const MatchSchema = createMatchSchema(MAX_MATCH_ROUND);
const StoredMatchSchema = createMatchSchema(MAX_LEGACY_ROUND_ROBIN_ROUNDS);

function createTournamentFormatConfigSchema(maxSwissConfiguredRounds: number) {
  return z
    .object({
      numberOfRounds: z.number().int().min(1).max(maxSwissConfiguredRounds).optional(),
      winsToQualify: z.number().int().min(1).max(MAX_MATCH_ROUND).optional(),
      qualifyingPlayers: z.number().int().positive().optional(),
      groupCount: z.number().int().min(1).max(MAX_GROUP_COUNT).optional(),
      playersPerGroup: z.number().int().positive().optional(),
      advancePerGroup: z.number().int().positive().optional(),
      knockoutFormat: z.enum(['single-elimination', 'double-elimination']).optional(),
    })
    .optional();
}

export const TournamentFormatConfigSchema = createTournamentFormatConfigSchema(MAX_SWISS_CONFIGURED_ROUNDS);
const StoredTournamentFormatConfigSchema = createTournamentFormatConfigSchema(MAX_MATCH_ROUND);

function createTournamentSchema(options: { allowLegacy: boolean }) {
  const { allowLegacy } = options;
  const formatConfigSchema = allowLegacy
    ? StoredTournamentFormatConfigSchema
    : TournamentFormatConfigSchema;
  const matchSchema = allowLegacy ? StoredMatchSchema : MatchSchema;
  const maxMatches = allowLegacy ? MAX_LEGACY_ROUND_ROBIN_MATCHES : MAX_TOURNAMENT_MATCHES;

  const objectSchema = z
    .object({
      id: z.string(),
      name: NameSchema,
      format: z.enum(['single-elimination', 'double-elimination', 'round-robin', 'swiss', 'group-knockout']).optional(),
      formatConfig: formatConfigSchema,
      status: z.enum(['draft', 'active', 'completed']),
      players: boundedArray(PlayerSchema, MAX_TOURNAMENT_PLAYERS),
      matches: boundedArray(matchSchema, maxMatches),
      createdAt: z.coerce.date(),
      completedAt: z.coerce.date().nullable(),
      groupStageComplete: z.boolean().optional(),
      swissQualificationComplete: z.boolean().optional(),
      currentSwissRound: z.number().int().min(1).max(MAX_MATCH_ROUND).optional(),
    })
    .superRefine((data, ctx) => {
      const format = data.format ?? inferFormatFromMatches(data.matches);
      const playerCount = data.players.length;

      if (format === 'swiss') {
        if (
          allowLegacy &&
          data.formatConfig?.winsToQualify === undefined &&
          data.formatConfig?.numberOfRounds !== undefined &&
          data.formatConfig.numberOfRounds > MAX_SWISS_CONFIGURED_ROUNDS
        ) {
          const reachedRound = getSwissReachedRound(data.currentSwissRound, data.matches);
          if (reachedRound <= MAX_SWISS_CONFIGURED_ROUNDS) {
            ctx.addIssue({
              code: 'custom',
              path: ['formatConfig', 'numberOfRounds'],
              message: `Swiss numberOfRounds ${data.formatConfig.numberOfRounds} exceeds maximum ${MAX_SWISS_CONFIGURED_ROUNDS}`,
            });
            return;
          }
        }

        const maxSwissRound = getMaxRoundForMatch('swiss', 'swiss', playerCount, data.formatConfig)!;
        if (data.currentSwissRound !== undefined && data.currentSwissRound > maxSwissRound) {
          ctx.addIssue({
            code: 'custom',
            path: ['currentSwissRound'],
            message: `Swiss currentSwissRound ${data.currentSwissRound} exceeds maximum ${maxSwissRound}`,
          });
          return;
        }
      }

      const playerIds = format === 'group-knockout' ? new Set(data.players.map((p) => p.id)) : null;
      const maxAllowedGroups =
        format === 'group-knockout'
          ? Math.min(MAX_GROUP_COUNT, data.formatConfig?.groupCount ?? MAX_GROUP_COUNT)
          : 0;
      const distinctGroups = format === 'group-knockout' ? new Set<string>() : null;
      const playerGroup = format === 'group-knockout' ? new Map<string, string>() : null;

      if (format === 'group-knockout' && distinctGroups && playerGroup) {
        for (let i = 0; i < data.players.length; i++) {
          const player = data.players[i];
          if (player.groupId === undefined) continue;
          if (player.groupId.trim().length === 0) {
            ctx.addIssue({
              code: 'custom',
              path: ['players', i, 'groupId'],
              message: 'Player groupId must be a non-empty string',
            });
            return;
          }
          distinctGroups.add(player.groupId);
          if (distinctGroups.size > maxAllowedGroups) {
            ctx.addIssue({
              code: 'custom',
              path: ['players', i, 'groupId'],
              message: `Group count exceeds maximum ${maxAllowedGroups}`,
            });
            return;
          }
          const existingGroup = playerGroup.get(player.id);
          if (existingGroup !== undefined && existingGroup !== player.groupId) {
            ctx.addIssue({
              code: 'custom',
              path: ['players', i, 'groupId'],
              message: 'Player belongs to multiple groups',
            });
            return;
          }
          playerGroup.set(player.id, player.groupId);
        }
      }

      for (let i = 0; i < data.matches.length; i++) {
        const match = data.matches[i];
        if (
          format === 'swiss' &&
          match.bracket === 'swiss' &&
          data.currentSwissRound !== undefined &&
          match.round > data.currentSwissRound
        ) {
          ctx.addIssue({
            code: 'custom',
            path: ['matches', i, 'round'],
            message: `Swiss match round ${match.round} exceeds currentSwissRound ${data.currentSwissRound}`,
          });
          return;
        }
        const maxRound = getMaxRoundForMatch(format, match.bracket, playerCount, data.formatConfig, {
          allowLegacyRoundRobin: allowLegacy,
        });
        if (maxRound === null) {
          ctx.addIssue({
            code: 'custom',
            path: ['matches', i, 'bracket'],
            message: `Match bracket "${match.bracket}" is not valid for format "${format}"`,
          });
          return;
        } else if (match.round > maxRound) {
          ctx.addIssue({
            code: 'custom',
            path: ['matches', i, 'round'],
            message: `Match round ${match.round} exceeds maximum ${maxRound} for ${format} (${match.bracket})`,
          });
          return;
        }

        if (format === 'group-knockout' && match.bracket === 'group' && playerIds && distinctGroups && playerGroup) {
          if (typeof match.groupId !== 'string' || match.groupId.trim().length === 0) {
            ctx.addIssue({
              code: 'custom',
              path: ['matches', i, 'groupId'],
              message: 'Group match requires a non-empty groupId',
            });
            return;
          }
          distinctGroups.add(match.groupId);
          if (distinctGroups.size > maxAllowedGroups) {
            ctx.addIssue({
              code: 'custom',
              path: ['matches', i, 'groupId'],
              message: `Group count exceeds maximum ${maxAllowedGroups}`,
            });
            return;
          }
          if (match.player1Id !== null && match.player2Id !== null && match.player1Id === match.player2Id) {
            ctx.addIssue({
              code: 'custom',
              path: ['matches', i],
              message: 'Group match cannot pair a player against themselves',
            });
            return;
          }
          for (const participantId of [match.player1Id, match.player2Id]) {
            if (participantId === null) continue;
            if (!playerIds.has(participantId)) {
              ctx.addIssue({
                code: 'custom',
                path: ['matches', i],
                message: 'Group match references an unknown player',
              });
              return;
            }
            const assignedGroup = playerGroup.get(participantId);
            if (assignedGroup !== undefined && assignedGroup !== match.groupId) {
              ctx.addIssue({
                code: 'custom',
                path: ['matches', i, 'groupId'],
                message: 'Player belongs to multiple groups',
              });
              return;
            }
            playerGroup.set(participantId, match.groupId);
          }
          if (
            match.winnerId !== null &&
            match.winnerId !== match.player1Id &&
            match.winnerId !== match.player2Id
          ) {
            ctx.addIssue({
              code: 'custom',
              path: ['matches', i, 'winnerId'],
              message: 'Group match winner must be one of the match participants',
            });
            return;
          }
        }
      }
    });

  return z
    .unknown()
    .transform((val, ctx) => {
      const limits = allowLegacy
        ? storedTournamentLimitsFor(val)
        : DEFAULT_TOURNAMENT_COLLECTION_LIMITS;
      const countError = checkTournamentCollectionCounts(val, limits);
      if (countError) {
        ctx.addIssue({
          code: 'custom',
          path: countError.field === 'total' ? [] : [countError.field],
          message: `Collection "${countError.field}" exceeds maximum of ${countError.max} items`,
        });
        return z.NEVER;
      }
      return val;
    })
    .pipe(objectSchema);
}

export const TournamentSchema = createTournamentSchema({ allowLegacy: false });
const StoredTournamentSchema = createTournamentSchema({ allowLegacy: true });

export const PlayerListEntrySchema = z.object({ name: NameSchema });

const PlayerListObjectSchema = z.object({
  id: z.string(),
  name: NameSchema,
  players: boundedArray(PlayerListEntrySchema, MAX_PLAYER_LIST_PLAYERS),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export const PlayerListSchema = z
  .unknown()
  .transform((val, ctx) => {
    const countError = checkPlayerListCollectionCounts(val);
    if (countError) {
      ctx.addIssue({
        code: 'custom',
        path: [countError.field],
        message: `Collection "${countError.field}" exceeds maximum of ${countError.max} items`,
      });
      return z.NEVER;
    }
    return val;
  })
  .pipe(PlayerListObjectSchema);

/**
 * Migrate stored tournament data before validation:
 * - Infer missing `format` from existing matches (defaulting to double-elimination).
 * - Clamp previously saved Swiss `formatConfig.numberOfRounds` above
 *   `MAX_SWISS_CONFIGURED_ROUNDS` (up to `MAX_MATCH_ROUND`) when play has not
 *   yet gone past `MAX_SWISS_CONFIGURED_ROUNDS`. Already-progressed legacy Swiss
 *   events keep their configured round count untouched.
 */
function migrateTournament(data: unknown): unknown {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  let record = data as Record<string, unknown>;

  if (!record.format) {
    // Infer format from existing matches if possible. A non-list `matches`
    // fails schema validation below and is kept as an unreadable entry.
    const matches: unknown[] = Array.isArray(record.matches) ? record.matches : [];
    record = { ...record, format: inferFormatFromMatches(matches) };
  }

  if (
    record.format === 'swiss' &&
    record.formatConfig &&
    typeof record.formatConfig === 'object' &&
    !Array.isArray(record.formatConfig)
  ) {
    const formatConfig = record.formatConfig as Record<string, unknown>;
    const rounds = formatConfig.numberOfRounds;
    if (
      typeof rounds === 'number' &&
      Number.isInteger(rounds) &&
      rounds > MAX_SWISS_CONFIGURED_ROUNDS &&
      rounds <= MAX_MATCH_ROUND
    ) {
      const progressedPastCap =
        formatConfig.winsToQualify === undefined &&
        getSwissReachedRoundFromRaw(record) > MAX_SWISS_CONFIGURED_ROUNDS;
      if (!progressedPastCap) {
        record = {
          ...record,
          formatConfig: {
            ...formatConfig,
            numberOfRounds: MAX_SWISS_CONFIGURED_ROUNDS,
          },
        };
      }
    }
  }

  return record;
}

function parseTournament(data: unknown) {
  const countError = checkTournamentCollectionCounts(data, storedTournamentLimitsFor(data));
  if (countError) {
    return {
      tournament: null,
      error: new Error(`Collection "${countError.field}" exceeds maximum of ${countError.max} items`),
    };
  }
  // Apply migration first
  const result = StoredTournamentSchema.safeParse(migrateTournament(data));
  if (!result.success) return { tournament: null, error: result.error };
  // Ensure format has a default value
  const tournament = {
    ...result.data,
    format: result.data.format || 'double-elimination',
  } as Tournament;
  return { tournament, error: null };
}

export function validateTournament(data: unknown): Tournament | null {
  const { tournament, error } = parseTournament(data);
  if (error) console.warn('Invalid tournament data:', error);
  return tournament;
}

export function validateTournaments(data: unknown): Tournament[] {
  return partitionTournaments(data).valid;
}

/**
 * Split stored tournament data into tournaments that pass validation and the raw
 * entries that don't. Invalid entries are returned untouched so callers can keep
 * them in storage instead of erasing data the app can't read yet.
 */
export function partitionTournaments(data: unknown): { valid: Tournament[]; invalid: unknown[] } {
  if (data === null || data === undefined) return { valid: [], invalid: [] };
  // Anything that isn't a list is unreadable as a whole; keep it as one entry
  if (!Array.isArray(data)) return { valid: [], invalid: [data] };

  const valid: Tournament[] = [];
  const invalid: unknown[] = [];
  for (const item of data) {
    const { tournament } = parseTournament(item);
    if (tournament) valid.push(tournament);
    else invalid.push(item);
  }
  return { valid, invalid };
}

export function validatePlayerList(data: unknown): PlayerList | null {
  const countError = checkPlayerListCollectionCounts(data);
  if (countError) {
    console.warn('Invalid player list data:', `Collection "${countError.field}" exceeds maximum of ${countError.max} items`);
    return null;
  }
  const result = PlayerListSchema.safeParse(data);
  if (result.success) {
    return result.data;
  }
  console.warn('Invalid player list data:', result.error);
  return null;
}

/**
 * Split stored player-list data into lists that pass validation and the raw
 * entries that don't. Invalid entries are returned untouched so callers can keep
 * them in storage instead of erasing data the app can't sync or read.
 */
export function partitionPlayerLists(data: unknown): { valid: PlayerList[]; invalid: unknown[] } {
  if (data === null || data === undefined) return { valid: [], invalid: [] };
  if (!Array.isArray(data)) return { valid: [], invalid: [data] };

  const valid: PlayerList[] = [];
  const invalid: unknown[] = [];
  for (const item of data) {
    const countError = checkPlayerListCollectionCounts(item);
    if (countError) {
      invalid.push(item);
      continue;
    }
    const result = PlayerListSchema.safeParse(item);
    if (result.success) valid.push(result.data);
    else invalid.push(item);
  }
  return { valid, invalid };
}

export function validatePlayerLists(data: unknown): PlayerList[] {
  if (!Array.isArray(data)) {
    return [];
  }
  const validated: PlayerList[] = [];
  for (const item of data) {
    const list = validatePlayerList(item);
    if (list) {
      validated.push(list);
    }
  }
  return validated;
}
