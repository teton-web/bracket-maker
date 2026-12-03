import { describe, expect, test } from 'bun:test';
import {
  generateBracket,
  generateKnockoutFromGroups,
  generateKnockoutFromSwiss,
  generateSwissNextRound,
  updateMatchResult,
} from '@/lib/bracket';
import {
  MAX_MATCH_ROUND,
  TournamentSchema,
  getEliminationMaxRounds,
  getMaxRoundForMatch,
  partitionTournaments,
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
  });
});
