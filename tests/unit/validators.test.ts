import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  generateBracket,
  generateKnockoutFromGroups,
  generateKnockoutFromSwiss,
  generateSwissNextRound,
  updateMatchResult,
} from '@/lib/bracket';
import { countQualifiedPlayers, getPlayerRecord } from '@/lib/standings';
import { validateSyncData } from '@/lib/sync/handlers';
import {
  MAX_MATCH_ROUND,
  MAX_SWISS_CONFIGURED_ROUNDS,
  MIN_SWISS_CONFIGURED_ROUNDS,
  TournamentSchema,
  getEliminationMaxRounds,
  getMaxRoundForMatch,
  getSwissQualificationMaxRounds,
  isValidSwissConfiguredRounds,
  partitionTournaments,
  sanitizeTournamentFormatConfig,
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
      legacy('group', [match('g1', 'group'), match('w1', 'winners')]),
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
    expect(getMaxRoundForMatch('swiss', 'swiss', 1000)).toBe(MAX_MATCH_ROUND);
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
        ...savedAboveCap,
        matches: [makeMatch('swiss', MAX_SWISS_CONFIGURED_ROUNDS + 1)],
      })
    ).toBeNull();
    expect(
      validateTournament({
        ...savedAboveCap,
        currentSwissRound: MAX_SWISS_CONFIGURED_ROUNDS + 1,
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
});
