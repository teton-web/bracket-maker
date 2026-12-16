import { describe, expect, test } from 'bun:test';
import { parseCsvRows, serializeCsv, serializeCsvCell } from '@/lib/csv';
import { exportToCSV as exportTournamentToCSV } from '@/lib/exportTournament';
import { exportToCSV as exportPlayerListToCSV, parseCSV, parseJSON } from '@/lib/playerListIO';
import { MAX_NAME_LENGTH } from '@/lib/validators';
import type { PlayerList, Tournament } from '@/types/tournament';

describe('shared CSV serializer', () => {
  test('leaves plain values unquoted and escapes delimiters, quotes, and line breaks', () => {
    expect(serializeCsvCell('Alice')).toBe('Alice');
    expect(serializeCsvCell('Smith, Jr.')).toBe('"Smith, Jr."');
    expect(serializeCsvCell('A;B')).toBe('"A;B"');
    expect(serializeCsvCell('Bob "Ace" Jones')).toBe('"Bob ""Ace"" Jones"');
    expect(serializeCsvCell('Line 1\nLine 2')).toBe('"Line 1\nLine 2"');
    expect(serializeCsvCell('Line 1\r\nLine 2')).toBe('"Line 1\r\nLine 2"');
  });

  test('prefixes formula-like text so spreadsheet cells remain literal', () => {
    for (const value of ['=1+1', '+2+2', '-3+3', '@SUM(A1:A2)', '\t=1+1', '\r=1+1', '\n=1+1', ' =1+1', '  +1']) {
      const serialized = serializeCsvCell(value);
      const parsed = parseCsvRows(serialized);
      expect(parsed).toEqual([[`'${value}`]]);
      expect(parsed[0][0].startsWith("'")).toBe(true);
    }
  });

  test('combines literal prefixing with RFC 4180 quoting for complex cells', () => {
    const complex = '=HYPERLINK("https://example.test","Label")';
    const csv = serializeCsv([['Player'], [complex]]);
    const rows = parseCsvRows(csv);
    expect(rows).toEqual([['Player'], [`'${complex}`]]);
  });
});

describe('player-list CSV export and import', () => {
  test('keeps plain lists clean and preserves complex and formula-like names in one cell', () => {
    const plain: PlayerList = {
      id: 'l1',
      name: 'Regulars',
      players: [{ name: 'Ana' }, { name: 'Ben' }, { name: 'Cal' }],
      createdAt: new Date('2026-11-01T00:00:00Z'),
      updatedAt: new Date('2026-11-01T00:00:00Z'),
    };
    expect(exportPlayerListToCSV(plain)).toBe('name\nAna\nBen\nCal');

    const trickyNames = [
      'Smith, Jr.',
      'Bob "Ace" Jones',
      'Two\nLines',
      '=SUM(A1:A2)',
      '+1+1',
      '-10',
      '@team',
      '\t=1+1',
      '\r=1+1',
    ];
    const tricky: PlayerList = {
      ...plain,
      id: 'l2',
      players: trickyNames.map((name) => ({ name })),
    };

    const csv = exportPlayerListToCSV(tricky);
    const rows = parseCsvRows(csv);
    expect(rows).toHaveLength(1 + trickyNames.length);
    expect(rows[0]).toEqual(['name']);
    for (const row of rows.slice(1)) {
      expect(row).toHaveLength(1);
    }
    expect(rows[1][0]).toBe('Smith, Jr.');
    expect(rows[2][0]).toBe('Bob "Ace" Jones');
    expect(rows[3][0]).toBe('Two\nLines');
    expect(rows[4][0]).toBe("'=SUM(A1:A2)");
    expect(rows[5][0]).toBe("'+1+1");
    expect(rows[6][0]).toBe("'-10");
    expect(rows[7][0]).toBe("'@team");
    expect(rows[8][0]).toBe("'\t=1+1");
    expect(rows[9][0]).toBe("'\r=1+1");
  });

  test('parseCSV reads both plain and quoted RFC 4180 player-list files', () => {
    expect(parseCSV('name\nAna\nBen\nCal\n')).toEqual(['Ana', 'Ben', 'Cal']);
    expect(parseCSV('name\n"Smith, Jr."\n"Bob ""Ace"" Jones"\n"Line 1\nLine 2"\n')).toEqual([
      'Smith, Jr.',
      'Bob "Ace" Jones',
      'Line 1\nLine 2',
    ]);
  });

  test('parseCSV preserves unquoted commas from legacy one-name-per-line exports alongside quoted rows', () => {
    expect(parseCSV('name\nSmith, Jr.\nAlice')).toEqual(['Smith, Jr.', 'Alice']);
    expect(parseCSV('name\r\nSmith, Jr.\r\nDoe, Jane, III\r\nAlice\r\n')).toEqual([
      'Smith, Jr.',
      'Doe, Jane, III',
      'Alice',
    ]);
    expect(parseCSV('Smith, Jr.\nAlice')).toEqual(['Smith, Jr.', 'Alice']);
    expect(
      parseCSV('\uFEFFname\n"Smith, Jr."\nDoe, Jr.\n"Bob ""Ace"" Jones"\n"Line 1\nLine 2"\nAlice\n')
    ).toEqual(['Smith, Jr.', 'Doe, Jr.', 'Bob "Ace" Jones', 'Line 1\nLine 2', 'Alice']);

    const roundTripList: PlayerList = {
      id: 'l-rt',
      name: 'Round Trip',
      players: [{ name: 'Smith, Jr.' }, { name: 'Bob "Ace" Jones' }, { name: 'Alice' }],
      createdAt: new Date('2026-11-01T00:00:00Z'),
      updatedAt: new Date('2026-11-01T00:00:00Z'),
    };
    expect(parseCSV(exportPlayerListToCSV(roundTripList))).toEqual([
      'Smith, Jr.',
      'Bob "Ace" Jones',
      'Alice',
    ]);
  });

  test('parseCSV and parseJSON clamp over-long player and list names to MAX_NAME_LENGTH', () => {
    const longAscii = 'A'.repeat(MAX_NAME_LENGTH + 45);
    const splitEmoji = `${'B'.repeat(MAX_NAME_LENGTH - 1)}😀extra`;
    const padded = `   ${'C'.repeat(MAX_NAME_LENGTH + 15)}   `;
    const spaceAtBoundary = `${'D'.repeat(MAX_NAME_LENGTH - 1)} tail`;

    expect(parseCSV(`name\n${longAscii}\n${splitEmoji}\n${padded}\n${spaceAtBoundary}\nAlice\n`)).toEqual([
      'A'.repeat(MAX_NAME_LENGTH),
      'B'.repeat(MAX_NAME_LENGTH - 1),
      'C'.repeat(MAX_NAME_LENGTH),
      'D'.repeat(MAX_NAME_LENGTH - 1),
      'Alice',
    ]);

    const parsedJson = parseJSON(
      JSON.stringify({
        name: `  ${'L'.repeat(MAX_NAME_LENGTH - 1)}🏆suffix  `,
        players: [longAscii, splitEmoji, '   ', 'Alice'],
      })
    );
    expect(parsedJson).toEqual({
      name: 'L'.repeat(MAX_NAME_LENGTH - 1),
      players: ['A'.repeat(MAX_NAME_LENGTH), 'B'.repeat(MAX_NAME_LENGTH - 1), 'Alice'],
    });

    expect(() => parseJSON(JSON.stringify({ name: '   ', players: ['Alice'] }))).toThrow(
      /missing or invalid "name" field/
    );
  });
});

describe('tournament CSV export', () => {
  test('preserves each name in one cell and keeps formula-like names literal', () => {
    const tournament: Tournament = {
      id: 't-csv-1',
      name: 'Friday Cup',
      format: 'single-elimination',
      status: 'completed',
      players: [
        { id: 'p1', name: 'Bob "Ace", Jr.', seed: 1, wins: 1, losses: 0 },
        { id: 'p2', name: '=SUM(A1:A2)', seed: 2, wins: 0, losses: 1 },
        { id: 'p3', name: 'Line1\nLine2', seed: 3, wins: 0, losses: 1 },
        { id: 'p4', name: '+10+20', seed: 4, wins: 1, losses: 0 },
      ],
      matches: [
        {
          id: 'winners-r1-m1',
          round: 1,
          position: 1,
          bracket: 'winners',
          player1Id: 'p1',
          player2Id: 'p2',
          player1Score: 3,
          player2Score: 1,
          winnerId: 'p1',
        },
        {
          id: 'winners-r1-m2',
          round: 1,
          position: 2,
          bracket: 'winners',
          player1Id: 'p3',
          player2Id: 'p4',
          player1Score: 0,
          player2Score: 3,
          winnerId: 'p4',
        },
      ],
      createdAt: new Date('2026-11-01T00:00:00Z'),
      completedAt: new Date('2026-11-02T00:00:00Z'),
    };

    const csv = exportTournamentToCSV(tournament);
    const rows = parseCsvRows(csv);
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row).toHaveLength(9);
    }

    expect(rows[1][4]).toBe('Bob "Ace", Jr.');
    expect(rows[1][6]).toBe("'=SUM(A1:A2)");
    expect(rows[1][8]).toBe('Bob "Ace", Jr.');

    expect(rows[2][4]).toBe('Line1\nLine2');
    expect(rows[2][6]).toBe("'+10+20");
    expect(rows[2][8]).toBe("'+10+20");
  });
});
