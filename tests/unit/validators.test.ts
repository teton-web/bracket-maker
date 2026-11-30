import { describe, expect, test } from 'bun:test';
import { partitionTournaments } from '@/lib/validators';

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
});
