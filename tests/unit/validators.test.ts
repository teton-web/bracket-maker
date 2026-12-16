import { describe, expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  generateBracket,
  generateGroupKnockoutBracket,
  generateKnockoutFromGroups,
  generateKnockoutFromSwiss,
  generateRoundRobinBracket,
  generateSwissNextRound,
  updateMatchResult,
} from '@/lib/bracket';
import { countQualifiedPlayers, getPlayerRecord } from '@/lib/standings';
import { validateSyncData } from '@/lib/sync/handlers';
import {
  PLAYER_LISTS_STORAGE_KEY,
  STORAGE_KEY,
  loadPlayerLists,
  loadTournaments,
  loadVisiblePlayerLists,
  loadVisibleTournaments,
  savePlayerList,
  savePlayerLists,
  saveTournaments,
  storageKeyFor,
} from '@/lib/storage';
import { MAX_SYNC_NAME_LENGTH } from '@/lib/sync/types';
import {
  MAX_GROUP_COUNT,
  MAX_LEGACY_ROUND_ROBIN_PLAYERS,
  MAX_MATCH_ROUND,
  MAX_NAME_LENGTH,
  MAX_PLAYER_LIST_PLAYERS,
  MAX_ROUND_ROBIN_PLAYERS,
  MAX_ROUND_ROBIN_ROUNDS,
  MAX_SWISS_CONFIGURED_ROUNDS,
  MAX_TOURNAMENT_MATCHES,
  MAX_TOURNAMENT_PLAYERS,
  MAX_TOURNAMENT_TOTAL_ITEMS,
  MIN_SWISS_CONFIGURED_ROUNDS,
  MatchSchema,
  PlayerListEntrySchema,
  PlayerListSchema,
  PlayerSchema,
  TournamentSchema,
  checkPlayerListCollectionCounts,
  checkProjectedScheduleSize,
  checkTournamentCollectionCounts,
  clampName,
  clampRecordNames,
  getEliminationMaxRounds,
  getMaxPlayersForFormat,
  getMaxRoundForMatch,
  getProjectedScheduleSize,
  getSwissFixedMaxRounds,
  getSwissQualificationMaxRounds,
  isValidRoundRobinPlayerCount,
  isValidSwissConfiguredRounds,
  normalizeNameInput,
  partitionPlayerLists,
  partitionTournaments,
  sanitizeTournamentFormatConfig,
  validatePlayerList,
  validateTournament,
} from '@/lib/validators';
import type { Player, TournamentFormat } from '@/types/tournament';

const validTournament = {
  id: 't-valid',
  name: 'Friday Night',
  format: 'single-elimination',
  status: 'draft',
  players: [
    { id: 'p1', name: 'Alice', seed: 1 },
    { id: 'p2', name: 'Bob', seed: 2 },
  ],
  matches: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  completedAt: null,
};

describe('partitionTournaments', () => {
  test('keeps entries that fail validation instead of dropping them', () => {
    const missingName = { ...validTournament, id: 't-bad', name: '' };
    const futureFormat = { ...validTournament, id: 't-future', format: 'ladder' };
    const { valid, invalid } = partitionTournaments([validTournament, missingName, futureFormat]);

    expect(valid.map((t) => t.id)).toEqual(['t-valid']);
    expect(valid[0].createdAt).toBeInstanceOf(Date);
    // Invalid entries come back untouched so they can be written back as-is
    expect(invalid).toEqual([missingName, futureFormat]);
    expect(invalid[0]).toBe(missingName);
  });

  test('handles junk entries without throwing', () => {
    const { valid, invalid } = partitionTournaments([null, 42, 'oops', validTournament]);
    expect(valid).toHaveLength(1);
    expect(invalid).toEqual([null, 42, 'oops']);
  });

  test('keeps an unreadable non-list value as a single entry', () => {
    expect(partitionTournaments('not json')).toEqual({ valid: [], invalid: ['not json'] });
    expect(partitionTournaments({ some: 'object' })).toEqual({ valid: [], invalid: [{ some: 'object' }] });
  });

  test('treats missing storage as empty', () => {
    expect(partitionTournaments(null)).toEqual({ valid: [], invalid: [] });
    expect(partitionTournaments(undefined)).toEqual({ valid: [], invalid: [] });
    expect(partitionTournaments([])).toEqual({ valid: [], invalid: [] });
  });
});

// WCP bm-6: tournaments saved before `format` existed still infer their format after the lint cleanup
describe('legacy tournaments without a format', () => {
  const match = (id: string, bracket: string) => ({
    id,
    bracket,
    round: 1,
    position: 1,
    player1Id: 'p1',
    player2Id: 'p2',
    player1Score: null,
    player2Score: null,
    winnerId: null,
    isBye: false,
    nextMatchId: null,
    nextMatchPosition: null,
    loserNextMatchId: null,
    loserNextMatchPosition: null,
  });
  const legacy = (id: string, matches: unknown) => {
    const entry: Record<string, unknown> = { ...validTournament, id, matches };
    delete entry.format;
    return entry;
  };

  test('infers the format from the saved matches', () => {
    const { valid } = partitionTournaments([
      legacy('none', []),
      legacy('winners', [match('w1', 'winners')]),
      legacy('losers', [match('w1', 'winners'), match('l1', 'losers')]),
      legacy('grand', [match('g1', 'grand-finals')]),
      legacy('rr', [match('r1', 'round-robin')]),
      legacy('swiss', [match('s1', 'swiss')]),
      legacy('group', [{ ...match('g1', 'group'), groupId: 'group-1' }, match('w1', 'winners')]),
    ]);
    expect(Object.fromEntries(valid.map((t) => [t.id, t.format]))).toEqual({
      none: 'double-elimination',
      winners: 'single-elimination',
      losers: 'double-elimination',
      grand: 'double-elimination',
      rr: 'round-robin',
      swiss: 'swiss',
      group: 'group-knockout',
    });
  });

  test('keeps a legacy entry with unreadable matches instead of throwing', () => {
    const notAList = legacy('bad-matches', { w1: match('w1', 'winners') });
    const nullMatch = legacy('null-match', [null]);
    const { valid, invalid } = partitionTournaments([notAList, nullMatch, validTournament]);
    expect(valid.map((t) => t.id)).toEqual(['t-valid']);
    expect(invalid).toEqual([notAList, nullMatch]);
  });

  test('rejects legacy entries with out-of-range match rounds', () => {
    const outOfRange = legacy('bad-round', [{ ...match('w1', 'winners'), round: 2 }]);
    expect(TournamentSchema.safeParse(outOfRange).success).toBe(false);
    expect(validateTournament(outOfRange)).toBeNull();
  });
});

describe('match round bounds', () => {
  const makePlayers = (count: number): Player[] =>
    Array.from({ length: count }, (_, i) => ({ id: `p${i + 1}`, name: `Player ${i + 1}`, seed: i + 1 }));

  const makeMatch = (bracket: string, round: number) => ({
    id: `m-${bracket}-${round}`,
    bracket,
    round,
    position: 1,
    player1Id: 'p1',
    player2Id: 'p2',
    player1Score: null,
    player2Score: null,
    winnerId: null,
    isBye: false,
    nextMatchId: null,
    nextMatchPosition: null,
    loserNextMatchId: null,
    loserNextMatchPosition: null,
  });

  test('accepts brackets generated across all formats and player counts', () => {
    for (const format of ['single-elimination', 'double-elimination', 'round-robin', 'swiss'] as TournamentFormat[]) {
      for (const n of [2, 3, 4, 5, 8, 16, 33]) {
        const players = makePlayers(n);
        const matches = generateBracket(players, format);
        const result = TournamentSchema.safeParse({
          ...validTournament,
          format,
          status: 'active',
          players,
          matches,
        });
        expect(result.success).toBe(true);
      }
    }

    // Group-knockout with single and double elimination knockouts
    for (const knockoutFormat of ['single-elimination', 'double-elimination'] as const) {
      const players = makePlayers(8);
      const formatConfig = { groupCount: 2, advancePerGroup: 2, knockoutFormat };
      let groupMatches = generateBracket(players, 'group-knockout', formatConfig);
      for (const m of [...groupMatches]) {
        groupMatches = updateMatchResult(groupMatches, m.id, 2, 1);
      }
      const knockoutMatches = generateKnockoutFromGroups(players, groupMatches, formatConfig);
      expect(
        TournamentSchema.safeParse({
          ...validTournament,
          format: 'group-knockout',
          formatConfig,
          status: 'active',
          groupStageComplete: true,
          players,
          matches: [...groupMatches, ...knockoutMatches],
        }).success
      ).toBe(true);
    }

    // Swiss with subsequent rounds and qualification knockout
    const swissPlayers = makePlayers(8);
    let swissMatches = generateBracket(swissPlayers, 'swiss');
    for (const m of [...swissMatches]) swissMatches = updateMatchResult(swissMatches, m.id, 2, 1);
    const round2 = generateSwissNextRound(swissPlayers, swissMatches, 1);
    const knockout = generateKnockoutFromSwiss(swissPlayers.slice(0, 4));
    expect(
      TournamentSchema.safeParse({
        ...validTournament,
        format: 'swiss',
        formatConfig: { winsToQualify: 2, qualifyingPlayers: 4 },
        status: 'active',
        swissQualificationComplete: true,
        currentSwissRound: 2,
        players: swissPlayers,
        matches: [...swissMatches, ...round2, ...knockout],
      }).success
    ).toBe(true);
  });

  test('bounds single-elimination rounds by player count and hard cap', () => {
    const players4 = makePlayers(4);
    expect(
      TournamentSchema.safeParse({
        ...validTournament,
        format: 'single-elimination',
        players: players4,
        matches: [makeMatch('winners', 2)],
      }).success
    ).toBe(true);
    expect(
      TournamentSchema.safeParse({
        ...validTournament,
        format: 'single-elimination',
        players: players4,
        matches: [makeMatch('winners', 3)],
      }).success
    ).toBe(false);
    expect(
      TournamentSchema.safeParse({
        ...validTournament,
        format: 'single-elimination',
        players: players4,
        matches: [makeMatch('winners', MAX_MATCH_ROUND + 1)],
      }).success
    ).toBe(false);
    expect(
      TournamentSchema.safeParse({
        ...validTournament,
        format: 'single-elimination',
        players: players4,
        matches: [makeMatch('losers', 1)],
      }).success
    ).toBe(false);
  });

  test('bounds double-elimination winners, losers and grand-finals rounds by player count', () => {
    const players8 = makePlayers(8); // winners <= 3, losers <= 4, grand-finals <= 2
    expect(getEliminationMaxRounds(8)).toEqual({ winners: 3, losers: 4, grandFinals: 2 });

    expect(
      TournamentSchema.safeParse({
        ...validTournament,
        format: 'double-elimination',
        players: players8,
        matches: [makeMatch('winners', 3), makeMatch('losers', 4), makeMatch('grand-finals', 2)],
      }).success
    ).toBe(true);

    expect(
      TournamentSchema.safeParse({
        ...validTournament,
        format: 'double-elimination',
        players: players8,
        matches: [makeMatch('winners', 4)],
      }).success
    ).toBe(false);
    expect(
      TournamentSchema.safeParse({
        ...validTournament,
        format: 'double-elimination',
        players: players8,
        matches: [makeMatch('losers', 5)],
      }).success
    ).toBe(false);
    expect(
      TournamentSchema.safeParse({
        ...validTournament,
        format: 'double-elimination',
        players: players8,
        matches: [makeMatch('grand-finals', 3)],
      }).success
    ).toBe(false);
  });

  test('bounds round-robin, swiss, group-knockout and hard absolute caps', () => {
    // Round-robin: 4 players -> max 3 rounds; 5 players -> max 5 rounds
    expect(getMaxRoundForMatch('round-robin', 'round-robin', 4)).toBe(3);
    expect(getMaxRoundForMatch('round-robin', 'round-robin', 5)).toBe(5);
    expect(
      TournamentSchema.safeParse({
        ...validTournament,
        format: 'round-robin',
        players: makePlayers(4),
        matches: [makeMatch('round-robin', 4)],
      }).success
    ).toBe(false);

    // Swiss: configured numberOfRounds and currentSwissRound are bounded
    expect(
      TournamentSchema.safeParse({
        ...validTournament,
        format: 'swiss',
        formatConfig: { numberOfRounds: 50 },
        players: makePlayers(4),
        matches: [],
      }).success
    ).toBe(false);
    expect(
      TournamentSchema.safeParse({
        ...validTournament,
        format: 'swiss',
        currentSwissRound: 11,
        players: makePlayers(4),
        matches: [],
      }).success
    ).toBe(false);

    // Hard absolute cap applies even for very large player counts
    expect(getEliminationMaxRounds(1_000_000)).toEqual({ winners: 16, losers: 30, grandFinals: 2 });
    expect(getMaxRoundForMatch('round-robin', 'round-robin', 1000)).toBe(MAX_MATCH_ROUND);
    expect(getMaxRoundForMatch('swiss', 'swiss', 1000)).toBe(10);
    expect(getMaxRoundForMatch('swiss', 'swiss', 1000, { numberOfRounds: 500 })).toBe(MAX_MATCH_ROUND);
    expect(
      getMaxRoundForMatch('swiss', 'swiss', 100, { winsToQualify: 10, qualifyingPlayers: 16 })
    ).toBe(MAX_MATCH_ROUND);
  });

  test('accepts Swiss qualification runs through completion including multi-bye rounds and still enforces upper bounds', () => {
    // 4 players, 2 wins to qualify, 4 qualifier slots:
    // higher-ranked player winning each match leaves 1 player at 0-3 after round 3,
    // who then earns two byes in rounds 4 and 5 to qualify.
    const config4 = { winsToQualify: 2, qualifyingPlayers: 4 };
    const players4 = makePlayers(4);
    let matches = generateBracket(players4, 'swiss', config4);
    let round = 1;

    while (countQualifiedPlayers(matches, players4, config4.winsToQualify) < config4.qualifyingPlayers) {
      for (const m of matches.filter((match) => match.round === round && !match.winnerId)) {
        matches = updateMatchResult(matches, m.id, 2, 1);
      }

      expect(
        TournamentSchema.safeParse({
          ...validTournament,
          format: 'swiss',
          formatConfig: config4,
          status: 'active',
          currentSwissRound: round,
          players: players4,
          matches,
        }).success
      ).toBe(true);

      if (countQualifiedPlayers(matches, players4, config4.winsToQualify) >= config4.qualifyingPlayers) {
        break;
      }

      const nextRound = generateSwissNextRound(players4, matches, round, config4);
      expect(nextRound.length).toBeGreaterThan(0);
      matches = [...matches, ...nextRound];
      round++;
    }

    expect(round).toBe(5);
    expect(countQualifiedPlayers(matches, players4, config4.winsToQualify)).toBe(4);
    expect(matches.filter((m) => m.bracket === 'swiss' && m.isBye)).toHaveLength(3);

    const qualified = players4.filter((p) => getPlayerRecord(matches, p.id).wins >= config4.winsToQualify);
    const knockout = generateKnockoutFromSwiss(qualified);
    expect(
      TournamentSchema.safeParse({
        ...validTournament,
        format: 'swiss',
        formatConfig: config4,
        status: 'active',
        swissQualificationComplete: true,
        currentSwissRound: round,
        players: players4,
        matches: [...matches, ...knockout],
      }).success
    ).toBe(true);

    // Larger qualification run through completion (8 players, 3 wins to qualify, 4 qualifiers)
    const config8 = { winsToQualify: 3, qualifyingPlayers: 4 };
    const players8 = makePlayers(8);
    let matches8 = generateBracket(players8, 'swiss', config8);
    let round8 = 1;
    while (countQualifiedPlayers(matches8, players8, config8.winsToQualify) < config8.qualifyingPlayers) {
      for (const m of matches8.filter((match) => match.round === round8 && !match.winnerId)) {
        matches8 = updateMatchResult(matches8, m.id, 2, 1);
      }
      if (countQualifiedPlayers(matches8, players8, config8.winsToQualify) >= config8.qualifyingPlayers) break;
      const next = generateSwissNextRound(players8, matches8, round8, config8);
      expect(next.length).toBeGreaterThan(0);
      matches8 = [...matches8, ...next];
      round8++;
    }
    expect(
      TournamentSchema.safeParse({
        ...validTournament,
        format: 'swiss',
        formatConfig: config8,
        status: 'active',
        swissQualificationComplete: true,
        currentSwissRound: round8,
        players: players8,
        matches: [...matches8, ...generateKnockoutFromSwiss(players8.slice(0, 4))],
      }).success
    ).toBe(true);

    // Qualification bound still rejects rounds above the computed ceiling and above MAX_MATCH_ROUND
    const maxFor4 = getSwissQualificationMaxRounds(4, config4);
    expect(maxFor4).toBeGreaterThanOrEqual(5);
    expect(maxFor4).toBeLessThan(MAX_MATCH_ROUND);
    expect(
      TournamentSchema.safeParse({
        ...validTournament,
        format: 'swiss',
        formatConfig: config4,
        players: players4,
        matches: [makeMatch('swiss', maxFor4 + 1)],
      }).success
    ).toBe(false);
    expect(
      TournamentSchema.safeParse({
        ...validTournament,
        format: 'swiss',
        formatConfig: config4,
        currentSwissRound: maxFor4 + 1,
        players: players4,
        matches: [],
      }).success
    ).toBe(false);
  });

  test('shares configured Swiss round cap, preserves saved tournaments, and blocks persisting above cap', () => {
    expect(MAX_SWISS_CONFIGURED_ROUNDS).toBe(10);
    expect(MAX_SWISS_CONFIGURED_ROUNDS).toBeLessThan(MAX_MATCH_ROUND);

    const players8 = makePlayers(8);
    const savedAtCap = {
      ...validTournament,
      id: 'swiss-10',
      format: 'swiss' as const,
      formatConfig: { numberOfRounds: MAX_SWISS_CONFIGURED_ROUNDS },
      players: players8,
      matches: [],
    };

    // 8 players with numberOfRounds = 10 is accepted directly by schema, loaders, and sync validation
    expect(TournamentSchema.safeParse(savedAtCap).success).toBe(true);
    expect(validateTournament(savedAtCap)?.formatConfig?.numberOfRounds).toBe(MAX_SWISS_CONFIGURED_ROUNDS);
    expect(partitionTournaments([savedAtCap]).invalid).toEqual([]);
    expect(validateSyncData('tournaments', savedAtCap.id, savedAtCap)).toBe(savedAtCap.name);

    // Previously saved 8-player Swiss tournament with numberOfRounds = 11 remains readable via clamp on parse
    const savedAboveCap = {
      ...validTournament,
      id: 'swiss-11',
      format: 'swiss' as const,
      formatConfig: { numberOfRounds: MAX_SWISS_CONFIGURED_ROUNDS + 1 },
      players: players8,
      matches: [makeMatch('swiss', 1)],
      currentSwissRound: 1,
    };
    const migrated = validateTournament(savedAboveCap);
    expect(migrated).not.toBeNull();
    expect(migrated?.formatConfig?.numberOfRounds).toBe(MAX_SWISS_CONFIGURED_ROUNDS);
    // Input object is not mutated
    expect(savedAboveCap.formatConfig.numberOfRounds).toBe(MAX_SWISS_CONFIGURED_ROUNDS + 1);

    const partitioned = partitionTournaments([savedAtCap, savedAboveCap]);
    expect(partitioned.invalid).toEqual([]);
    expect(partitioned.valid.map((t) => [t.id, t.formatConfig?.numberOfRounds])).toEqual([
      ['swiss-10', MAX_SWISS_CONFIGURED_ROUNDS],
      ['swiss-11', MAX_SWISS_CONFIGURED_ROUNDS],
    ]);
    // Migrated output satisfies strict schema and sync validation
    expect(TournamentSchema.safeParse(migrated).success).toBe(true);
    expect(validateSyncData('tournaments', 'swiss-11', migrated)).toBe(validTournament.name);

    // Match-round bounds and hard MAX_MATCH_ROUND ceiling remain enforced
    expect(
      validateTournament({
        ...savedAtCap,
        matches: [makeMatch('swiss', MAX_SWISS_CONFIGURED_ROUNDS + 1)],
      })
    ).toBeNull();
    expect(
      validateTournament({
        ...savedAtCap,
        currentSwissRound: MAX_SWISS_CONFIGURED_ROUNDS + 1,
      })
    ).toBeNull();
    expect(
      validateTournament({
        ...savedAboveCap,
        matches: [makeMatch('swiss', MAX_SWISS_CONFIGURED_ROUNDS + 1)],
      })
    ).toBeNull();
    expect(
      validateTournament({
        ...savedAboveCap,
        currentSwissRound: MAX_SWISS_CONFIGURED_ROUNDS + 2,
      })
    ).toBeNull();
    expect(
      validateTournament({
        ...savedAboveCap,
        formatConfig: { numberOfRounds: MAX_MATCH_ROUND + 1 },
      })
    ).toBeNull();

    // New saves cannot persist above the shared cap
    expect(TournamentSchema.safeParse(savedAboveCap).success).toBe(false);
    expect(validateSyncData('tournaments', savedAboveCap.id, savedAboveCap)).toBeNull();
    expect(
      TournamentSchema.safeParse({
        ...validTournament,
        format: 'swiss',
        formatConfig: { numberOfRounds: MAX_SWISS_CONFIGURED_ROUNDS + 1 },
        players: makePlayers(16),
        matches: [],
      }).success
    ).toBe(false);

    expect(isValidSwissConfiguredRounds(MIN_SWISS_CONFIGURED_ROUNDS)).toBe(true);
    expect(isValidSwissConfiguredRounds(MAX_SWISS_CONFIGURED_ROUNDS)).toBe(true);
    expect(isValidSwissConfiguredRounds(MIN_SWISS_CONFIGURED_ROUNDS - 1)).toBe(false);
    expect(isValidSwissConfiguredRounds(MAX_SWISS_CONFIGURED_ROUNDS + 1)).toBe(false);
    expect(isValidSwissConfiguredRounds(5.5)).toBe(false);
    expect(isValidSwissConfiguredRounds(Number.NaN)).toBe(false);

    const sanitizedHigh = sanitizeTournamentFormatConfig('swiss', {
      numberOfRounds: MAX_SWISS_CONFIGURED_ROUNDS + 1,
    });
    expect(sanitizedHigh).toEqual({ numberOfRounds: MAX_SWISS_CONFIGURED_ROUNDS });
    expect(sanitizeTournamentFormatConfig('swiss', { numberOfRounds: 0 })).toEqual({ numberOfRounds: 1 });
    expect(
      TournamentSchema.safeParse({
        ...savedAboveCap,
        formatConfig: sanitizedHigh,
      }).success
    ).toBe(true);

    // Create form and context save paths wire the shared constant and guards
    const newPage = readFileSync('app/tournament/new/page.tsx', 'utf8');
    expect(newPage).toContain('MAX_SWISS_CONFIGURED_ROUNDS');
    expect(newPage).toContain('isValidSwissConfiguredRounds');
    const swissRoundsInput = newPage.match(/<input[\s\S]*?id="swiss-rounds"[\s\S]*?\/>/);
    expect(swissRoundsInput).not.toBeNull();
    expect(swissRoundsInput?.[0]).toContain('max={MAX_SWISS_CONFIGURED_ROUNDS}');
    expect(swissRoundsInput?.[0]).not.toContain('max={10}');

    const contextSource = readFileSync('contexts/TournamentContext.tsx', 'utf8');
    expect(contextSource).toContain('sanitizeTournamentFormatConfig');
  });

  test('bounds fixed-round Swiss to reachable rounds and preserves already-progressed legacy Swiss events', () => {
    const players32 = makePlayers(32);

    // Configured fixed rounds: 32 players with 5 rounds cannot reach round 6
    expect(getSwissFixedMaxRounds(32, { numberOfRounds: 5 })).toBe(5);
    expect(getMaxRoundForMatch('swiss', 'swiss', 32, { numberOfRounds: 5 })).toBe(5);
    expect(
      TournamentSchema.safeParse({
        ...validTournament,
        format: 'swiss',
        formatConfig: { numberOfRounds: 5 },
        status: 'active',
        currentSwissRound: 5,
        players: players32,
        matches: [makeMatch('swiss', 5)],
      }).success
    ).toBe(true);
    expect(
      TournamentSchema.safeParse({
        ...validTournament,
        format: 'swiss',
        formatConfig: { numberOfRounds: 5 },
        status: 'active',
        currentSwissRound: 6,
        players: players32,
        matches: [makeMatch('swiss', 6)],
      }).success
    ).toBe(false);
    expect(
      TournamentSchema.safeParse({
        ...validTournament,
        format: 'swiss',
        formatConfig: { numberOfRounds: 5 },
        status: 'active',
        currentSwissRound: 5,
        players: players32,
        matches: [makeMatch('swiss', 6)],
      }).success
    ).toBe(false);

    // Unconfigured fixed rounds default to ceil(log2(playerCount)): 32 -> 5, 8 -> 3, 4 -> 2
    expect(getSwissFixedMaxRounds(32)).toBe(5);
    expect(getSwissFixedMaxRounds(8)).toBe(3);
    expect(getSwissFixedMaxRounds(4)).toBe(2);
    expect(getSwissFixedMaxRounds(2)).toBe(1);
    expect(
      TournamentSchema.safeParse({
        ...validTournament,
        format: 'swiss',
        status: 'active',
        currentSwissRound: 5,
        players: players32,
        matches: [makeMatch('swiss', 5)],
      }).success
    ).toBe(true);
    expect(
      TournamentSchema.safeParse({
        ...validTournament,
        format: 'swiss',
        status: 'active',
        currentSwissRound: 6,
        players: players32,
        matches: [makeMatch('swiss', 6)],
      }).success
    ).toBe(false);
    expect(
      TournamentSchema.safeParse({
        ...validTournament,
        format: 'swiss',
        status: 'active',
        currentSwissRound: 3,
        players: makePlayers(4),
        matches: [makeMatch('swiss', 3)],
      }).success
    ).toBe(false);

    // Match round above currentSwissRound is rejected
    expect(
      TournamentSchema.safeParse({
        ...validTournament,
        format: 'swiss',
        formatConfig: { numberOfRounds: 5 },
        status: 'active',
        currentSwissRound: 2,
        players: players32,
        matches: [makeMatch('swiss', 3)],
      }).success
    ).toBe(false);

    // Legacy already-progressed Swiss tournament configured above MAX_SWISS_CONFIGURED_ROUNDS
    // remains readable without rewriting formatConfig.numberOfRounds
    const progressedLegacy = {
      ...validTournament,
      id: 'swiss-legacy-12',
      format: 'swiss' as const,
      formatConfig: { numberOfRounds: 12 },
      status: 'active' as const,
      currentSwissRound: 11,
      players: makePlayers(16),
      matches: Array.from({ length: 11 }, (_, idx) => makeMatch('swiss', idx + 1)),
    };

    const readLegacy = validateTournament(progressedLegacy);
    expect(readLegacy).not.toBeNull();
    expect(readLegacy?.formatConfig?.numberOfRounds).toBe(12);
    expect(readLegacy?.currentSwissRound).toBe(11);
    expect(partitionTournaments([progressedLegacy]).invalid).toEqual([]);

    // Updating an already-progressed legacy Swiss tournament preserves its configured round count
    expect(
      sanitizeTournamentFormatConfig('swiss', { numberOfRounds: 12 }, {
        currentSwissRound: 11,
        matches: progressedLegacy.matches,
      })
    ).toEqual({ numberOfRounds: 12 });

    // Strict write schema still blocks creating/syncing new records above MAX_SWISS_CONFIGURED_ROUNDS
    expect(TournamentSchema.safeParse(progressedLegacy).success).toBe(false);
    expect(validateSyncData('tournaments', progressedLegacy.id, progressedLegacy)).toBeNull();

    // Even for already-progressed legacy Swiss, rounds above numberOfRounds or MAX_MATCH_ROUND fail
    expect(
      validateTournament({
        ...progressedLegacy,
        currentSwissRound: 13,
        matches: [...progressedLegacy.matches, makeMatch('swiss', 13)],
      })
    ).toBeNull();
    expect(
      validateTournament({
        ...progressedLegacy,
        formatConfig: { numberOfRounds: MAX_MATCH_ROUND + 1 },
      })
    ).toBeNull();
  });

  test('aligns round-robin limits while keeping previously saved larger schedules readable', () => {
    expect(MAX_ROUND_ROBIN_PLAYERS).toBe(64);
    expect(MAX_ROUND_ROBIN_ROUNDS).toBe(63);
    expect(MAX_ROUND_ROBIN_ROUNDS).toBeLessThanOrEqual(MAX_MATCH_ROUND);
    expect(isValidRoundRobinPlayerCount(2)).toBe(true);
    expect(isValidRoundRobinPlayerCount(MAX_ROUND_ROBIN_PLAYERS)).toBe(true);
    expect(isValidRoundRobinPlayerCount(1)).toBe(false);
    expect(isValidRoundRobinPlayerCount(MAX_ROUND_ROBIN_PLAYERS + 1)).toBe(false);
    expect(isValidRoundRobinPlayerCount(257)).toBe(false);

    // Max-size round-robin created through bracket generation validates directly
    const maxPlayers = makePlayers(MAX_ROUND_ROBIN_PLAYERS);
    const maxMatches = generateRoundRobinBracket(maxPlayers);
    expect(maxMatches).toHaveLength((MAX_ROUND_ROBIN_PLAYERS * (MAX_ROUND_ROBIN_PLAYERS - 1)) / 2);
    const maxRound = maxMatches.reduce((highest, match) => Math.max(highest, match.round), 0);
    expect(maxRound).toBe(MAX_ROUND_ROBIN_ROUNDS);

    const maxTournament = {
      ...validTournament,
      id: 'rr-max',
      format: 'round-robin' as const,
      status: 'active' as const,
      players: maxPlayers,
      matches: maxMatches,
    };
    expect(TournamentSchema.safeParse(maxTournament).success).toBe(true);
    expect(validateTournament(maxTournament)).not.toBeNull();
    expect(validateSyncData('tournaments', maxTournament.id, maxTournament)).toBe(maxTournament.name);

    // Previously saved larger round-robin schedules (including legacy 257-player round 257) stay readable
    const legacy257 = {
      ...validTournament,
      id: 'rr-legacy-257',
      format: 'round-robin' as const,
      status: 'active' as const,
      players: makePlayers(257),
      matches: [makeMatch('round-robin', 1), makeMatch('round-robin', 257)],
    };
    const parsedLegacy257 = validateTournament(legacy257);
    expect(parsedLegacy257).not.toBeNull();
    expect(parsedLegacy257?.matches[1].round).toBe(257);
    expect(partitionTournaments([legacy257]).invalid).toEqual([]);

    // Strict write schema still enforces MAX_MATCH_ROUND on new writes
    expect(TournamentSchema.safeParse(legacy257).success).toBe(false);

    // Out-of-range legacy round-robin rounds (above player schedule or above legacy cap) are rejected
    expect(
      validateTournament({
        ...legacy257,
        matches: [makeMatch('round-robin', 258)],
      })
    ).toBeNull();
    expect(
      validateTournament({
        ...validTournament,
        id: 'rr-too-large',
        format: 'round-robin',
        players: makePlayers(MAX_LEGACY_ROUND_ROBIN_PLAYERS + 2),
        matches: [makeMatch('round-robin', MAX_LEGACY_ROUND_ROBIN_PLAYERS + 1)],
      })
    ).toBeNull();

    // Form and context wire projected schedule and round-robin limits
    const newPage = readFileSync('app/tournament/new/page.tsx', 'utf8');
    expect(newPage).toContain('MAX_ROUND_ROBIN_PLAYERS');
    expect(newPage).toContain('checkProjectedScheduleSize');
    const contextSource = readFileSync('contexts/TournamentContext.tsx', 'utf8');
    expect(contextSource).toContain('checkProjectedScheduleSize');
  });

  test('validates projected schedule sizes across every format including group-knockout and Swiss qualification', () => {
    // Single & double elimination fit up to MAX_TOURNAMENT_PLAYERS
    expect(getMaxPlayersForFormat('single-elimination')).toBe(MAX_TOURNAMENT_PLAYERS);
    expect(getMaxPlayersForFormat('double-elimination')).toBe(MAX_TOURNAMENT_PLAYERS);
    expect(getProjectedScheduleSize('single-elimination', 1024)).toEqual({
      players: 1024,
      matches: 1023,
      totalItems: 2047,
    });
    expect(getProjectedScheduleSize('double-elimination', 1024)).toEqual({
      players: 1024,
      matches: 2047,
      totalItems: 3071,
    });
    expect(checkProjectedScheduleSize('single-elimination', MAX_TOURNAMENT_PLAYERS)).toBeNull();
    expect(checkProjectedScheduleSize('single-elimination', MAX_TOURNAMENT_PLAYERS + 1)?.reason).toBe('players');
    expect(checkProjectedScheduleSize('double-elimination', MAX_TOURNAMENT_PLAYERS)).toBeNull();
    expect(checkProjectedScheduleSize('double-elimination', MAX_TOURNAMENT_PLAYERS + 1)?.reason).toBe('players');

    // Round robin caps at MAX_ROUND_ROBIN_PLAYERS
    expect(getMaxPlayersForFormat('round-robin')).toBe(MAX_ROUND_ROBIN_PLAYERS);
    expect(checkProjectedScheduleSize('round-robin', MAX_ROUND_ROBIN_PLAYERS)).toBeNull();
    expect(checkProjectedScheduleSize('round-robin', MAX_ROUND_ROBIN_PLAYERS + 1)?.reason).toBe('players');

    // Fixed-round Swiss at max cap (1,024 players, 10 rounds = 5,120 matches, 6,144 total items) fits
    expect(getMaxPlayersForFormat('swiss', { numberOfRounds: MAX_SWISS_CONFIGURED_ROUNDS })).toBe(
      MAX_TOURNAMENT_PLAYERS
    );
    expect(
      getProjectedScheduleSize('swiss', MAX_TOURNAMENT_PLAYERS, {
        numberOfRounds: MAX_SWISS_CONFIGURED_ROUNDS,
      })
    ).toEqual({
      players: 1024,
      matches: 5120,
      totalItems: 6144,
    });
    expect(
      checkProjectedScheduleSize('swiss', MAX_TOURNAMENT_PLAYERS, {
        numberOfRounds: MAX_SWISS_CONFIGURED_ROUNDS,
      })
    ).toBeNull();

    // Swiss qualification: default settings fit 1,024 players, while higher winsToQualify hits total/match limits
    expect(
      checkProjectedScheduleSize('swiss', MAX_TOURNAMENT_PLAYERS, {
        winsToQualify: 3,
        qualifyingPlayers: 8,
      })
    ).toBeNull();
    const swissTotalOver = checkProjectedScheduleSize('swiss', MAX_TOURNAMENT_PLAYERS, {
      winsToQualify: 5,
      qualifyingPlayers: 8,
    });
    expect(swissTotalOver?.reason).toBe('total');
    expect(swissTotalOver?.projected.matches).toBeLessThanOrEqual(MAX_TOURNAMENT_MATCHES);
    expect(swissTotalOver?.projected.totalItems).toBeGreaterThan(MAX_TOURNAMENT_TOTAL_ITEMS);
    const swissMatchesOver = checkProjectedScheduleSize('swiss', MAX_TOURNAMENT_PLAYERS, {
      winsToQualify: 10,
      qualifyingPlayers: 16,
    });
    expect(swissMatchesOver?.reason).toBe('matches');

    // Group-knockout: 256 players with 4 groups projects 8,064 group + 7 knockout = 8,071 matches (blocked)
    const gk4Config = {
      groupCount: 4,
      advancePerGroup: 2,
      knockoutFormat: 'single-elimination' as const,
    };
    const gk256 = checkProjectedScheduleSize('group-knockout', 256, gk4Config);
    expect(gk256?.reason).toBe('matches');
    expect(gk256?.projected.matches).toBe(8071);

    // Exact max allowed group-knockout works for 2, 4, and 8 groups, and one over is blocked
    for (const cfg of [
      { groupCount: 2, advancePerGroup: 2, knockoutFormat: 'single-elimination' as const },
      gk4Config,
      { groupCount: 4, advancePerGroup: 4, knockoutFormat: 'double-elimination' as const },
      { groupCount: 8, advancePerGroup: 2, knockoutFormat: 'single-elimination' as const },
    ]) {
      const maxAllowed = getMaxPlayersForFormat('group-knockout', cfg);
      expect(maxAllowed).toBeGreaterThan(0);
      expect(maxAllowed).toBeLessThan(MAX_TOURNAMENT_PLAYERS);
      expect(checkProjectedScheduleSize('group-knockout', maxAllowed, cfg)).toBeNull();
      expect(checkProjectedScheduleSize('group-knockout', maxAllowed + 1, cfg)).not.toBeNull();
    }

    // Max allowed 4-group group-knockout (220 players) generates and validates through knockout completion
    const maxGk4 = getMaxPlayersForFormat('group-knockout', gk4Config);
    expect(maxGk4).toBe(220);
    const gkPlayers = makePlayers(maxGk4);
    const groupMatches = generateBracket(gkPlayers, 'group-knockout', gk4Config);
    expect(groupMatches).toHaveLength(5940);
    const scoredGroupMatches = groupMatches.map((m) => ({
      ...m,
      player1Score: 2,
      player2Score: 1,
      winnerId: m.player1Id,
    }));
    const knockoutMatches = generateKnockoutFromGroups(gkPlayers, scoredGroupMatches, gk4Config);
    expect(knockoutMatches).toHaveLength(7);
    const fullGk = {
      ...validTournament,
      id: 'gk-max-4',
      format: 'group-knockout' as const,
      formatConfig: gk4Config,
      status: 'active' as const,
      groupStageComplete: true,
      players: gkPlayers,
      matches: [...scoredGroupMatches, ...knockoutMatches],
    };
    expect(fullGk.matches).toHaveLength(getProjectedScheduleSize('group-knockout', maxGk4, gk4Config).matches);
    expect(TournamentSchema.safeParse(fullGk).success).toBe(true);
    expect(validateTournament(fullGk)).not.toBeNull();
    expect(partitionTournaments([fullGk]).invalid).toEqual([]);
  });

  test('reads legacy no-format round-robin schedules up to MAX_LEGACY_ROUND_ROBIN_PLAYERS while rejecting over-limit payloads cheaply', () => {
    const makeRRMatches = (playerCount: number, count: number) => {
      const maxRound = playerCount % 2 === 1 ? playerCount : playerCount - 1;
      return Array.from({ length: count }, (_, idx) => ({
        id: `legacy-rr-${idx}`,
        bracket: 'round-robin',
        round: (idx % maxRound) + 1,
        position: 1,
        player1Id: 'p1',
        player2Id: 'p2',
        player1Score: null,
        player2Score: null,
        winnerId: null,
        isBye: false,
        nextMatchId: null,
        nextMatchPosition: null,
        loserNextMatchId: null,
        loserNextMatchPosition: null,
      }));
    };

    // 112-player legacy no-format round-robin (6,216 matches > MAX_TOURNAMENT_MATCHES)
    const legacy112: Record<string, unknown> = {
      ...validTournament,
      id: 'legacy-rr-no-format-112',
      status: 'active',
      players: makePlayers(112),
      matches: makeRRMatches(112, (112 * 111) / 2),
    };
    delete legacy112.format;

    const validated112 = validateTournament(legacy112);
    expect(validated112).not.toBeNull();
    expect(validated112?.format).toBe('round-robin');
    expect(validated112?.matches).toHaveLength(6216);
    const partitioned112 = partitionTournaments([legacy112]);
    expect(partitioned112.invalid).toEqual([]);
    expect(partitioned112.valid).toHaveLength(1);
    expect(partitioned112.valid[0].format).toBe('round-robin');

    // Max legacy no-format round-robin (512 players, 130,816 matches, round 511)
    const maxLegacyMatches = (MAX_LEGACY_ROUND_ROBIN_PLAYERS * (MAX_LEGACY_ROUND_ROBIN_PLAYERS - 1)) / 2;
    const legacy512: Record<string, unknown> = {
      ...validTournament,
      id: 'legacy-rr-no-format-512',
      status: 'active',
      players: makePlayers(MAX_LEGACY_ROUND_ROBIN_PLAYERS),
      matches: makeRRMatches(MAX_LEGACY_ROUND_ROBIN_PLAYERS, maxLegacyMatches),
    };
    delete legacy512.format;

    const validated512 = validateTournament(legacy512);
    expect(validated512).not.toBeNull();
    expect(validated512?.format).toBe('round-robin');
    expect(validated512?.matches).toHaveLength(maxLegacyMatches);
    expect(partitionTournaments([legacy512]).invalid).toEqual([]);

    // Cheap O(1) pre-check rejections without element parsing
    const playerSpy = spyOn(PlayerSchema, 'safeParse');
    const matchSpy = spyOn(MatchSchema, 'safeParse');
    try {
      // Strict TournamentSchema still rejects legacy oversized no-format schedules before element parsing
      expect(TournamentSchema.safeParse(legacy112).success).toBe(false);
      expect(playerSpy).toHaveBeenCalledTimes(0);
      expect(matchSpy).toHaveBeenCalledTimes(0);

      // One match above 112-player round-robin schedule (6,217 > 6,216) rejected before element parsing
      const over112Matches = {
        ...legacy112,
        matches: [...(legacy112.matches as unknown[]), makeMatch('round-robin', 1)],
      };
      expect(validateTournament(over112Matches)).toBeNull();
      expect(partitionTournaments([over112Matches]).valid).toEqual([]);
      expect(playerSpy).toHaveBeenCalledTimes(0);
      expect(matchSpy).toHaveBeenCalledTimes(0);

      // Above MAX_LEGACY_ROUND_ROBIN_PLAYERS (513 players) rejected before element parsing
      const overLegacyPlayers: Record<string, unknown> = {
        ...validTournament,
        id: 'legacy-rr-513',
        status: 'active',
        players: makePlayers(MAX_LEGACY_ROUND_ROBIN_PLAYERS + 1),
        matches: Array(MAX_TOURNAMENT_MATCHES + 1).fill(makeMatch('round-robin', 1)),
      };
      delete overLegacyPlayers.format;
      expect(validateTournament(overLegacyPlayers)).toBeNull();
      expect(playerSpy).toHaveBeenCalledTimes(0);
      expect(matchSpy).toHaveBeenCalledTimes(0);

      // No-format non-round-robin payload over MAX_TOURNAMENT_MATCHES rejected before element parsing
      const overNonRR: Record<string, unknown> = {
        ...validTournament,
        id: 'legacy-winners-over',
        status: 'active',
        players: makePlayers(112),
        matches: Array(6216).fill(makeMatch('winners', 1)),
      };
      delete overNonRR.format;
      expect(validateTournament(overNonRR)).toBeNull();
      expect(playerSpy).toHaveBeenCalledTimes(0);
      expect(matchSpy).toHaveBeenCalledTimes(0);
    } finally {
      playerSpy.mockRestore();
      matchSpy.mockRestore();
    }
  });

  test('partitionPlayerLists preserves oversized and invalid player lists untouched', () => {
    const validList = {
      id: 'l-valid',
      name: 'Valid',
      players: [{ name: 'Alice' }, { name: 'Bob' }],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const oversizedList = {
      ...validList,
      id: 'l-oversized',
      name: 'Too Large',
      players: Array.from({ length: MAX_PLAYER_LIST_PLAYERS + 1 }, (_, i) => ({ name: `P${i + 1}` })),
    };

    const { valid, invalid } = partitionPlayerLists([validList, oversizedList]);
    expect(valid.map((l) => l.id)).toEqual(['l-valid']);
    expect(invalid).toEqual([oversizedList]);
    expect(invalid[0]).toBe(oversizedList);
  });

  test('enforces collection-count limits before element parsing and bounds error collection', () => {
    expect(
      checkTournamentCollectionCounts({
        players: Array(MAX_TOURNAMENT_PLAYERS + 1).fill(0),
        matches: [],
      })
    ).toEqual({
      field: 'players',
      count: MAX_TOURNAMENT_PLAYERS + 1,
      max: MAX_TOURNAMENT_PLAYERS,
    });
    expect(
      checkTournamentCollectionCounts({
        players: [],
        matches: Array(MAX_TOURNAMENT_MATCHES + 1).fill(0),
      })
    ).toEqual({
      field: 'matches',
      count: MAX_TOURNAMENT_MATCHES + 1,
      max: MAX_TOURNAMENT_MATCHES,
    });
    expect(
      checkTournamentCollectionCounts({
        players: Array(MAX_TOURNAMENT_PLAYERS).fill(0),
        matches: Array(MAX_TOURNAMENT_TOTAL_ITEMS - MAX_TOURNAMENT_PLAYERS + 1).fill(0),
      })
    ).toEqual({
      field: 'total',
      count: MAX_TOURNAMENT_TOTAL_ITEMS + 1,
      max: MAX_TOURNAMENT_TOTAL_ITEMS,
    });
    expect(
      checkPlayerListCollectionCounts({
        players: Array(MAX_PLAYER_LIST_PLAYERS + 1).fill(0),
      })
    ).toEqual({
      field: 'players',
      count: MAX_PLAYER_LIST_PLAYERS + 1,
      max: MAX_PLAYER_LIST_PLAYERS,
    });

    const playerSpy = spyOn(PlayerSchema, 'safeParse');
    const matchSpy = spyOn(MatchSchema, 'safeParse');
    const entrySpy = spyOn(PlayerListEntrySchema, 'safeParse');
    try {
      // Over per-collection matches limit: 0 player or match parses
      const overMatches = TournamentSchema.safeParse({
        ...validTournament,
        matches: Array(MAX_TOURNAMENT_MATCHES + 1).fill({}),
      });
      expect(overMatches.success).toBe(false);
      expect(playerSpy).toHaveBeenCalledTimes(0);
      expect(matchSpy).toHaveBeenCalledTimes(0);

      // Over combined total limit while each individual array is within its own cap: 0 parses
      const overTotal = TournamentSchema.safeParse({
        ...validTournament,
        players: makePlayers(MAX_TOURNAMENT_PLAYERS),
        matches: Array(MAX_TOURNAMENT_TOTAL_ITEMS - MAX_TOURNAMENT_PLAYERS + 1).fill({}),
      });
      expect(overTotal.success).toBe(false);
      expect(playerSpy).toHaveBeenCalledTimes(0);
      expect(matchSpy).toHaveBeenCalledTimes(0);

      // Under cap with many invalid match items: stops at the first invalid entry (1 parse, 1 issue)
      const manyInvalidMatches = TournamentSchema.safeParse({
        ...validTournament,
        matches: Array(500).fill({}),
      });
      expect(manyInvalidMatches.success).toBe(false);
      expect(matchSpy).toHaveBeenCalledTimes(1);
      if (!manyInvalidMatches.success) {
        expect(manyInvalidMatches.error.issues).toHaveLength(1);
      }

      // Over player-list limit: 0 entry parses
      const overList = PlayerListSchema.safeParse({
        id: 'l-over',
        name: 'Too Many',
        players: Array(MAX_PLAYER_LIST_PLAYERS + 1).fill({}),
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
      expect(overList.success).toBe(false);
      expect(entrySpy).toHaveBeenCalledTimes(0);

      // Under player-list cap with many invalid items: stops at first invalid entry
      const manyInvalidPlayers = PlayerListSchema.safeParse({
        id: 'l-bad',
        name: 'Bad Items',
        players: Array(200).fill({}),
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
      expect(manyInvalidPlayers.success).toBe(false);
      expect(entrySpy).toHaveBeenCalledTimes(1);
      if (!manyInvalidPlayers.success) {
        expect(manyInvalidPlayers.error.issues).toHaveLength(1);
      }
    } finally {
      playerSpy.mockRestore();
      matchSpy.mockRestore();
      entrySpy.mockRestore();
    }
  });

  test('validates group counts and group membership so inconsistent stored groups fail closed', () => {
    const players = makePlayers(20);
    const groupMatch = (id: string, groupId: string | undefined, p1: string, p2: string, winnerId: string | null = null) => ({
      id,
      bracket: 'group' as const,
      round: 1,
      position: 1,
      player1Id: p1,
      player2Id: p2,
      player1Score: null,
      player2Score: null,
      winnerId,
      isBye: false,
      ...(groupId !== undefined ? { groupId } : {}),
      nextMatchId: null,
      nextMatchPosition: null,
      loserNextMatchId: null,
      loserNextMatchPosition: null,
    });

    // Valid 8-group tournament passes
    const valid8 = {
      ...validTournament,
      format: 'group-knockout' as const,
      formatConfig: { groupCount: MAX_GROUP_COUNT, advancePerGroup: 1 },
      status: 'active' as const,
      players,
      matches: Array.from({ length: MAX_GROUP_COUNT }, (_, i) =>
        groupMatch(`gm-${i + 1}`, `group-${i + 1}`, `p${i * 2 + 1}`, `p${i * 2 + 2}`)
      ),
    };
    expect(TournamentSchema.safeParse(valid8).success).toBe(true);
    expect(validateTournament(valid8)).not.toBeNull();

    // Too many distinct groups (> MAX_GROUP_COUNT) fails closed in both strict and stored validation
    const tooManyGroups = {
      ...validTournament,
      format: 'group-knockout' as const,
      status: 'active' as const,
      players,
      matches: Array.from({ length: MAX_GROUP_COUNT + 1 }, (_, i) =>
        groupMatch(`gm-${i + 1}`, `group-${i + 1}`, `p${i * 2 + 1}`, `p${i * 2 + 2}`)
      ),
    };
    expect(TournamentSchema.safeParse(tooManyGroups).success).toBe(false);
    expect(validateTournament(tooManyGroups)).toBeNull();

    // More distinct groups than configured groupCount fails closed
    const exceedsConfiguredGroups = {
      ...validTournament,
      format: 'group-knockout' as const,
      formatConfig: { groupCount: 2, advancePerGroup: 1 },
      status: 'active' as const,
      players,
      matches: [
        groupMatch('gm-1', 'group-1', 'p1', 'p2'),
        groupMatch('gm-2', 'group-2', 'p3', 'p4'),
        groupMatch('gm-3', 'group-3', 'p5', 'p6'),
      ],
    };
    expect(TournamentSchema.safeParse(exceedsConfiguredGroups).success).toBe(false);
    expect(validateTournament(exceedsConfiguredGroups)).toBeNull();

    // formatConfig.groupCount above MAX_GROUP_COUNT fails closed
    const excessiveGroupConfig = {
      ...validTournament,
      format: 'group-knockout' as const,
      formatConfig: { groupCount: MAX_GROUP_COUNT + 1, advancePerGroup: 1 },
      status: 'draft' as const,
      players,
      matches: [],
    };
    expect(TournamentSchema.safeParse(excessiveGroupConfig).success).toBe(false);
    expect(validateTournament(excessiveGroupConfig)).toBeNull();
    expect(() =>
      generateGroupKnockoutBracket(players, { groupCount: MAX_GROUP_COUNT + 1, advancePerGroup: 1 })
    ).toThrow(RangeError);

    // Missing or empty groupId fails closed
    for (const badGroupId of [undefined, '', '   ']) {
      const missingGroup = {
        ...validTournament,
        format: 'group-knockout' as const,
        status: 'active' as const,
        players,
        matches: [groupMatch('gm-1', badGroupId, 'p1', 'p2')],
      };
      expect(TournamentSchema.safeParse(missingGroup).success).toBe(false);
      expect(validateTournament(missingGroup)).toBeNull();
    }

    // Unknown player ID in group match fails closed
    const unknownPlayer = {
      ...validTournament,
      format: 'group-knockout' as const,
      status: 'active' as const,
      players,
      matches: [groupMatch('gm-1', 'group-1', 'p1', 'ghost-player')],
    };
    expect(TournamentSchema.safeParse(unknownPlayer).success).toBe(false);
    expect(validateTournament(unknownPlayer)).toBeNull();

    // Player appearing in two different groups fails closed
    const duplicateGroupMember = {
      ...validTournament,
      format: 'group-knockout' as const,
      status: 'active' as const,
      players,
      matches: [
        groupMatch('gm-1', 'group-1', 'p1', 'p2'),
        groupMatch('gm-2', 'group-2', 'p1', 'p3'),
      ],
    };
    expect(TournamentSchema.safeParse(duplicateGroupMember).success).toBe(false);
    expect(validateTournament(duplicateGroupMember)).toBeNull();

    // Player.groupId conflicting with match.groupId fails closed
    const conflictingPlayerGroup = {
      ...validTournament,
      format: 'group-knockout' as const,
      status: 'active' as const,
      players: players.map((p, idx) => (idx === 0 ? { ...p, groupId: 'group-2' } : p)),
      matches: [groupMatch('gm-1', 'group-1', 'p1', 'p2')],
    };
    expect(TournamentSchema.safeParse(conflictingPlayerGroup).success).toBe(false);
    expect(validateTournament(conflictingPlayerGroup)).toBeNull();

    // Two roster entries assigning the same player id to different groups fail closed
    // even when matches are consistent with the second assignment (or when there are no matches)
    const duplicatePlayerIdAcrossGroups = {
      ...validTournament,
      format: 'group-knockout' as const,
      status: 'active' as const,
      players: [
        { id: 'p1', name: 'Player 1A', seed: 1, groupId: 'group-1' },
        { id: 'p1', name: 'Player 1B', seed: 2, groupId: 'group-2' },
        { id: 'p2', name: 'Player 2', seed: 3, groupId: 'group-2' },
      ],
      matches: [groupMatch('gm-1', 'group-2', 'p1', 'p2')],
    };
    expect(TournamentSchema.safeParse(duplicatePlayerIdAcrossGroups).success).toBe(false);
    expect(validateTournament(duplicatePlayerIdAcrossGroups)).toBeNull();
    expect(partitionTournaments([duplicatePlayerIdAcrossGroups]).valid).toEqual([]);

    const duplicatePlayerIdDraft = {
      ...duplicatePlayerIdAcrossGroups,
      status: 'draft' as const,
      matches: [],
    };
    expect(TournamentSchema.safeParse(duplicatePlayerIdDraft).success).toBe(false);
    expect(validateTournament(duplicatePlayerIdDraft)).toBeNull();

    // Self-match and invalid winner fail closed
    const selfMatch = {
      ...validTournament,
      format: 'group-knockout' as const,
      status: 'active' as const,
      players,
      matches: [groupMatch('gm-1', 'group-1', 'p1', 'p1')],
    };
    expect(TournamentSchema.safeParse(selfMatch).success).toBe(false);
    expect(validateTournament(selfMatch)).toBeNull();

    const invalidWinner = {
      ...validTournament,
      format: 'group-knockout' as const,
      status: 'active' as const,
      players,
      matches: [groupMatch('gm-1', 'group-1', 'p1', 'p2', 'p3')],
    };
    expect(TournamentSchema.safeParse(invalidWinner).success).toBe(false);
    expect(validateTournament(invalidWinner)).toBeNull();
  });
});

describe('name length cap helpers and schemas', () => {
  test('shares one 200-character constant and clamps strings cleanly at UTF-16 and surrogate boundaries', () => {
    expect(MAX_NAME_LENGTH).toBe(200);
    expect(MAX_SYNC_NAME_LENGTH).toBe(MAX_NAME_LENGTH);

    // Short and exact-length inputs stay unchanged
    expect(clampName('')).toBe('');
    expect(clampName('Alice')).toBe('Alice');
    const exact = 'a'.repeat(MAX_NAME_LENGTH);
    expect(clampName(exact)).toBe(exact);

    // Over-length ASCII clamps to MAX_NAME_LENGTH
    const over = 'x'.repeat(MAX_NAME_LENGTH + 75);
    const clampedOver = clampName(over);
    expect(clampedOver).toBe('x'.repeat(MAX_NAME_LENGTH));
    expect(clampName(clampedOver)).toBe(clampedOver);

    // Surrogate pair spanning the boundary drops the trailing high surrogate
    const emojiSplit = `${'a'.repeat(MAX_NAME_LENGTH - 1)}😀tail`;
    const clampedEmojiSplit = clampName(emojiSplit);
    expect(clampedEmojiSplit).toBe('a'.repeat(MAX_NAME_LENGTH - 1));
    expect(clampedEmojiSplit.length).toBe(MAX_NAME_LENGTH - 1);

    // Surrogate pair ending exactly on the boundary stays intact
    const emojiFits = `${'a'.repeat(MAX_NAME_LENGTH - 2)}😀tail`;
    const clampedEmojiFits = clampName(emojiFits);
    expect(clampedEmojiFits).toBe(`${'a'.repeat(MAX_NAME_LENGTH - 2)}😀`);
    expect(clampedEmojiFits.length).toBe(MAX_NAME_LENGTH);

    // Consecutive trailing lone high surrogates before the boundary are stripped when a prefix exists
    const loneHighs = `${'a'.repeat(MAX_NAME_LENGTH - 2)}\uD83D\uD83Dtail`;
    expect(clampName(loneHighs)).toBe('a'.repeat(MAX_NAME_LENGTH - 2));

    // Never returns empty for a non-empty input, even when only high surrogates exist within the cap
    expect(clampName('😀', 1).length).toBe(1);
    expect(clampName('\uD83D'.repeat(MAX_NAME_LENGTH + 5)).length).toBe(MAX_NAME_LENGTH);

    // normalizeNameInput trims before clamping and drops trailing whitespace exposed by clamping
    expect(normalizeNameInput('   ')).toBe('');
    expect(normalizeNameInput(`   ${'b'.repeat(MAX_NAME_LENGTH + 20)}   `)).toBe('b'.repeat(MAX_NAME_LENGTH));
    expect(normalizeNameInput(`${'c'.repeat(MAX_NAME_LENGTH - 1)} d`)).toBe('c'.repeat(MAX_NAME_LENGTH - 1));
  });

  test('clampRecordNames leaves within-cap records untouched and clamps over-long names', () => {
    const withinCap = {
      id: 't1',
      name: 'Friday Cup',
      players: [{ id: 'p1', name: 'Alice', seed: 1 }],
    };
    expect(clampRecordNames(withinCap)).toBe(withinCap);

    const overCap = {
      id: 't2',
      name: `${'T'.repeat(MAX_NAME_LENGTH - 1)}🏆extra`,
      players: [
        { id: 'p1', name: 'P'.repeat(MAX_NAME_LENGTH + 50), seed: 1 },
        { id: 'p2', name: 'Bob', seed: 2 },
      ],
    };
    const clamped = clampRecordNames(overCap);
    expect(clamped).not.toBe(overCap);
    expect(clamped.name).toBe('T'.repeat(MAX_NAME_LENGTH - 1));
    expect(clamped.players[0].name).toBe('P'.repeat(MAX_NAME_LENGTH));
    expect(clamped.players[1].name).toBe('Bob');
  });

  test('schemas and validators clamp over-long names without dropping legacy records', () => {
    const longTournamentName = `${'T'.repeat(MAX_NAME_LENGTH - 1)}🏆overflow`;
    const longPlayerName = 'P'.repeat(MAX_NAME_LENGTH + 40);
    const longWhitespaceName = ' '.repeat(MAX_NAME_LENGTH + 20);
    const legacyTournament = {
      ...validTournament,
      id: 't-legacy-names',
      name: longTournamentName,
      players: [
        { id: 'p1', name: longPlayerName, seed: 1 },
        { id: 'p2', name: longWhitespaceName, seed: 2 },
      ],
    };

    const parsedTournament = TournamentSchema.safeParse(legacyTournament);
    expect(parsedTournament.success).toBe(true);
    if (parsedTournament.success) {
      expect(parsedTournament.data.name).toBe('T'.repeat(MAX_NAME_LENGTH - 1));
      expect(parsedTournament.data.players[0].name).toBe('P'.repeat(MAX_NAME_LENGTH));
      expect(parsedTournament.data.players[1].name).toBe(' '.repeat(MAX_NAME_LENGTH));
    }

    const validatedTournament = validateTournament(legacyTournament);
    expect(validatedTournament?.name).toBe('T'.repeat(MAX_NAME_LENGTH - 1));
    expect(validatedTournament?.players[0].name).toBe('P'.repeat(MAX_NAME_LENGTH));
    expect(validatedTournament?.players[1].name).toBe(' '.repeat(MAX_NAME_LENGTH));

    const partitionedTournaments = partitionTournaments([legacyTournament]);
    expect(partitionedTournaments.invalid).toEqual([]);
    expect(partitionedTournaments.valid).toHaveLength(1);
    expect(partitionedTournaments.valid[0].name.length).toBeLessThanOrEqual(MAX_NAME_LENGTH);

    const legacyList = {
      id: 'l-legacy-names',
      name: 'L'.repeat(MAX_NAME_LENGTH + 30),
      players: [
        { name: `${'Q'.repeat(MAX_NAME_LENGTH - 1)}😀end` },
        { name: longWhitespaceName },
      ],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };

    const parsedList = PlayerListSchema.safeParse(legacyList);
    expect(parsedList.success).toBe(true);
    if (parsedList.success) {
      expect(parsedList.data.name).toBe('L'.repeat(MAX_NAME_LENGTH));
      expect(parsedList.data.players[0].name).toBe('Q'.repeat(MAX_NAME_LENGTH - 1));
      expect(parsedList.data.players[1].name).toBe(' '.repeat(MAX_NAME_LENGTH));
    }

    const validatedList = validatePlayerList(legacyList);
    expect(validatedList?.name).toBe('L'.repeat(MAX_NAME_LENGTH));
    expect(validatedList?.players[0].name).toBe('Q'.repeat(MAX_NAME_LENGTH - 1));

    const partitionedLists = partitionPlayerLists([legacyList]);
    expect(partitionedLists.invalid).toEqual([]);
    expect(partitionedLists.valid).toHaveLength(1);
    expect(partitionedLists.valid[0].name).toBe('L'.repeat(MAX_NAME_LENGTH));

    // Empty names remain rejected
    expect(PlayerSchema.safeParse({ id: 'p1', name: '', seed: 1 }).success).toBe(false);
    expect(PlayerListEntrySchema.safeParse({ name: '' }).success).toBe(false);
    expect(TournamentSchema.safeParse({ ...validTournament, name: '' }).success).toBe(false);
    expect(PlayerListSchema.safeParse({ ...legacyList, name: '' }).success).toBe(false);
  });

  test('storage load and save paths clamp over-long names while keeping legacy records', () => {
    const globals = globalThis as unknown as Record<string, unknown>;
    const savedWindow = Object.getOwnPropertyDescriptor(globals, 'window');
    const savedLocalStorage = Object.getOwnPropertyDescriptor(globals, 'localStorage');
    const map = new Map<string, string>();
    const storage: Storage = {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => {
        map.set(key, String(value));
      },
      removeItem: (key) => {
        map.delete(key);
      },
      clear: () => {
        map.clear();
      },
      get length() {
        return map.size;
      },
      key: (index) => [...map.keys()][index] ?? null,
    };
    const winTarget = new EventTarget();
    globals.localStorage = storage;
    globals.window = {
      localStorage: storage,
      addEventListener: winTarget.addEventListener.bind(winTarget),
      removeEventListener: winTarget.removeEventListener.bind(winTarget),
      dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
    };

    try {
      const legacyTournament = {
        ...validTournament,
        id: 't-storage',
        name: 'S'.repeat(MAX_NAME_LENGTH + 50),
        players: [
          { id: 'p1', name: `${'A'.repeat(MAX_NAME_LENGTH - 1)}😀more`, seed: 1 },
          { id: 'p2', name: 'Bob', seed: 2 },
        ],
      };
      const legacyList = {
        id: 'l-storage',
        name: 'R'.repeat(MAX_NAME_LENGTH + 60),
        players: [{ name: 'P'.repeat(MAX_NAME_LENGTH + 10) }],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      };
      storage.setItem(STORAGE_KEY, JSON.stringify([legacyTournament]));
      storage.setItem(PLAYER_LISTS_STORAGE_KEY, JSON.stringify([legacyList]));

      const loadedTournaments = loadTournaments(null);
      expect(loadedTournaments).toHaveLength(1);
      expect(loadedTournaments[0].id).toBe('t-storage');
      expect(loadedTournaments[0].name).toBe('S'.repeat(MAX_NAME_LENGTH));
      expect(loadedTournaments[0].players[0].name).toBe('A'.repeat(MAX_NAME_LENGTH - 1));
      expect(loadedTournaments[0].players[1].name).toBe('Bob');

      const loadedLists = loadPlayerLists(null);
      expect(loadedLists).toHaveLength(1);
      expect(loadedLists[0].id).toBe('l-storage');
      expect(loadedLists[0].name).toBe('R'.repeat(MAX_NAME_LENGTH));
      expect(loadedLists[0].players[0].name).toBe('P'.repeat(MAX_NAME_LENGTH));

      // Saving clamps names before persisting
      saveTournaments(
        [
          {
            ...loadedTournaments[0],
            name: 'Z'.repeat(MAX_NAME_LENGTH + 25),
            players: [
              { id: 'p1', name: 'Y'.repeat(MAX_NAME_LENGTH + 25), seed: 1 },
              { id: 'p2', name: 'Bob', seed: 2 },
            ],
          },
        ],
        null
      );
      const persistedTournaments = JSON.parse(storage.getItem(STORAGE_KEY) ?? '[]') as Array<{
        name: string;
        players: Array<{ name: string }>;
      }>;
      expect(persistedTournaments[0].name).toBe('Z'.repeat(MAX_NAME_LENGTH));
      expect(persistedTournaments[0].players[0].name).toBe('Y'.repeat(MAX_NAME_LENGTH));

      savePlayerLists(
        [
          {
            ...loadedLists[0],
            name: 'K'.repeat(MAX_NAME_LENGTH + 25),
            players: [{ name: 'M'.repeat(MAX_NAME_LENGTH + 25) }],
          },
        ],
        null
      );
      const persistedLists = JSON.parse(storage.getItem(PLAYER_LISTS_STORAGE_KEY) ?? '[]') as Array<{
        name: string;
        players: Array<{ name: string }>;
      }>;
      expect(persistedLists[0].name).toBe('K'.repeat(MAX_NAME_LENGTH));
      expect(persistedLists[0].players[0].name).toBe('M'.repeat(MAX_NAME_LENGTH));

      expect(
        savePlayerList(
          {
            id: 'l-saved',
            name: 'N'.repeat(MAX_NAME_LENGTH + 35),
            players: [{ name: 'W'.repeat(MAX_NAME_LENGTH + 35) }],
            createdAt: new Date('2026-01-01T00:00:00.000Z'),
            updatedAt: new Date('2026-01-01T00:00:00.000Z'),
          },
          null
        )
      ).toBe(true);
      const afterSingleSave = JSON.parse(storage.getItem(PLAYER_LISTS_STORAGE_KEY) ?? '[]') as Array<{
        id: string;
        name: string;
        players: Array<{ name: string }>;
      }>;
      const savedOne = afterSingleSave.find((entry) => entry.id === 'l-saved');
      expect(savedOne?.name).toBe('N'.repeat(MAX_NAME_LENGTH));
      expect(savedOne?.players[0].name).toBe('W'.repeat(MAX_NAME_LENGTH));
    } finally {
      if (savedWindow) Object.defineProperty(globals, 'window', savedWindow);
      else delete globals.window;
      if (savedLocalStorage) Object.defineProperty(globals, 'localStorage', savedLocalStorage);
      else delete globals.localStorage;
    }
  });

  test('storage loaders omit non-object and malformed entries so visible loaders never throw', () => {
    const globals = globalThis as unknown as Record<string, unknown>;
    const savedWindow = Object.getOwnPropertyDescriptor(globals, 'window');
    const savedLocalStorage = Object.getOwnPropertyDescriptor(globals, 'localStorage');
    const map = new Map<string, string>();
    const storage: Storage = {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => {
        map.set(key, String(value));
      },
      removeItem: (key) => {
        map.delete(key);
      },
      clear: () => {
        map.clear();
      },
      get length() {
        return map.size;
      },
      key: (index) => [...map.keys()][index] ?? null,
    };
    globals.localStorage = storage;
    globals.window = { localStorage: storage };

    try {
      const validList = {
        id: 'l-valid',
        name: 'Valid List',
        players: [{ name: 'Alice' }],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      };
      const validStoredTournament = {
        ...validTournament,
        id: 't-valid',
      };

      storage.setItem(
        storageKeyFor('player-lists', 'alice'),
        JSON.stringify([null, 42, 'bad', [], { missingId: true }, validList])
      );
      storage.setItem(PLAYER_LISTS_STORAGE_KEY, JSON.stringify([null, { ...validList, id: 'l-guest' }]));
      storage.setItem(
        storageKeyFor('tournaments', 'alice'),
        JSON.stringify([null, 42, 'bad', [], { missingId: true }, validStoredTournament])
      );
      storage.setItem(STORAGE_KEY, JSON.stringify([null, { ...validStoredTournament, id: 't-guest' }]));

      expect(loadPlayerLists('alice').map((l) => l.id)).toEqual(['l-valid']);
      expect(loadVisiblePlayerLists('alice').map((l) => l.id)).toEqual(['l-valid', 'l-guest']);
      expect(loadTournaments('alice').map((t) => t.id)).toEqual(['t-valid']);
      expect(loadVisibleTournaments('alice').map((t) => t.id)).toEqual(['t-valid', 't-guest']);
    } finally {
      if (savedWindow) Object.defineProperty(globals, 'window', savedWindow);
      else delete globals.window;
      if (savedLocalStorage) Object.defineProperty(globals, 'localStorage', savedLocalStorage);
      else delete globals.localStorage;
    }
  });

  test('clampName and normalizeNameInput tolerate non-string values without throwing', () => {
    expect(clampName(undefined as unknown as string)).toBe('');
    expect(clampName(null as unknown as string)).toBe('');
    expect(clampName(42 as unknown as string)).toBe('');
    expect(normalizeNameInput(undefined as unknown as string)).toBe('');
    expect(normalizeNameInput(null as unknown as string)).toBe('');
  });
});
