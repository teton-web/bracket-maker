import { z } from 'zod';
import type { BracketType, Tournament, PlayerList, TournamentFormat, TournamentFormatConfig } from '@/types/tournament';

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

/** Whether a configured Swiss fixed-round count is within the creation UI's allowed range. */
export function isValidSwissConfiguredRounds(rounds: number): boolean {
  return (
    Number.isInteger(rounds) &&
    rounds >= MIN_SWISS_CONFIGURED_ROUNDS &&
    rounds <= MAX_SWISS_CONFIGURED_ROUNDS
  );
}

/**
 * Clamp Swiss fixed-round configuration before saving so new tournaments cannot persist
 * values outside the validated cap.
 */
export function sanitizeTournamentFormatConfig(
  format: TournamentFormat,
  formatConfig?: TournamentFormatConfig
): TournamentFormatConfig | undefined {
  if (!formatConfig) return undefined;
  if (format !== 'swiss' || formatConfig.numberOfRounds === undefined) return formatConfig;
  const rounded = Number.isFinite(formatConfig.numberOfRounds)
    ? Math.trunc(formatConfig.numberOfRounds)
    : 1;
  const clamped = Math.min(MAX_SWISS_CONFIGURED_ROUNDS, Math.max(1, rounded));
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
  formatConfig?: TournamentFormatConfig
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
      return Math.min(MAX_MATCH_ROUND, Math.max(1, rrRounds));
    }

    case 'swiss': {
      if (bracket === 'winners') return elim.winners;
      if (bracket !== 'swiss') return null;
      if (formatConfig?.winsToQualify !== undefined) {
        return getSwissQualificationMaxRounds(playerCount, formatConfig);
      }
      const configured = Math.min(formatConfig?.numberOfRounds ?? 0, MAX_SWISS_CONFIGURED_ROUNDS);
      return Math.min(MAX_MATCH_ROUND, Math.max(1, playerCount, configured));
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
  const hasBracket = (bracket: string) =>
    matches.some((m) => typeof m === 'object' && m !== null && (m as { bracket?: unknown }).bracket === bracket);

  if (hasBracket('round-robin')) return 'round-robin';
  if (hasBracket('swiss')) return 'swiss';
  if (hasBracket('group')) return 'group-knockout';
  if (hasBracket('losers') || hasBracket('grand-finals')) return 'double-elimination';
  if (matches.length > 0) return 'single-elimination';
  return 'double-elimination';
}

export const PlayerSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  seed: z.number().int().positive(),
  wins: z.number().int().nonnegative().optional(),
  losses: z.number().int().nonnegative().optional(),
  groupId: z.string().optional(),
});

export const MatchSchema = z.object({
  id: z.string(),
  bracket: z.enum(['winners', 'losers', 'grand-finals', 'round-robin', 'swiss', 'group']),
  round: z.number().int().min(1).max(MAX_MATCH_ROUND),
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

export const TournamentFormatConfigSchema = z.object({
  numberOfRounds: z.number().int().min(1).max(MAX_SWISS_CONFIGURED_ROUNDS).optional(),
  winsToQualify: z.number().int().min(1).max(MAX_MATCH_ROUND).optional(),
  qualifyingPlayers: z.number().int().positive().optional(),
  groupCount: z.number().int().positive().optional(),
  playersPerGroup: z.number().int().positive().optional(),
  advancePerGroup: z.number().int().positive().optional(),
  knockoutFormat: z.enum(['single-elimination', 'double-elimination']).optional(),
}).optional();

export const TournamentSchema = z
  .object({
    id: z.string(),
    name: z.string().min(1),
    format: z.enum(['single-elimination', 'double-elimination', 'round-robin', 'swiss', 'group-knockout']).optional(),
    formatConfig: TournamentFormatConfigSchema,
    status: z.enum(['draft', 'active', 'completed']),
    players: z.array(PlayerSchema),
    matches: z.array(MatchSchema),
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
      const maxSwissRound = getMaxRoundForMatch('swiss', 'swiss', playerCount, data.formatConfig)!;
      if (data.currentSwissRound !== undefined && data.currentSwissRound > maxSwissRound) {
        ctx.addIssue({
          code: 'custom',
          path: ['currentSwissRound'],
          message: `Swiss currentSwissRound ${data.currentSwissRound} exceeds maximum ${maxSwissRound}`,
        });
      }
    }

    for (let i = 0; i < data.matches.length; i++) {
      const match = data.matches[i];
      const maxRound = getMaxRoundForMatch(format, match.bracket, playerCount, data.formatConfig);
      if (maxRound === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['matches', i, 'bracket'],
          message: `Match bracket "${match.bracket}" is not valid for format "${format}"`,
        });
      } else if (match.round > maxRound) {
        ctx.addIssue({
          code: 'custom',
          path: ['matches', i, 'round'],
          message: `Match round ${match.round} exceeds maximum ${maxRound} for ${format} (${match.bracket})`,
        });
      }
    }
  });

export const PlayerListSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  players: z.array(z.object({ name: z.string().min(1) })),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

/**
 * Migrate stored tournament data before validation:
 * - Infer missing `format` from existing matches (defaulting to double-elimination).
 * - Clamp previously saved Swiss `formatConfig.numberOfRounds` above
 *   `MAX_SWISS_CONFIGURED_ROUNDS` (up to `MAX_MATCH_ROUND`) so saved tournaments
 *   remain readable instead of failing validation.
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
      record = {
        ...record,
        formatConfig: {
          ...formatConfig,
          numberOfRounds: MAX_SWISS_CONFIGURED_ROUNDS,
        },
      };
    }
  }

  return record;
}

function parseTournament(data: unknown) {
  // Apply migration first
  const result = TournamentSchema.safeParse(migrateTournament(data));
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
  const result = PlayerListSchema.safeParse(data);
  if (result.success) {
    return result.data;
  }
  console.warn('Invalid player list data:', result.error);
  return null;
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
