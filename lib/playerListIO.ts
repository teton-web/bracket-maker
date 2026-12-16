import type { PlayerList } from '@/types/tournament';
import { parseCsvRows, serializeCsv } from '@/lib/csv';
import { normalizeNameInput } from '@/lib/validators';

export interface ImportedPlayerList {
  name: string;
  players: string[];
}

/**
 * Export a player list to CSV format
 */
export function exportToCSV(playerList: PlayerList): string {
  return serializeCsv([
    ['name'],
    ...playerList.players.map((p) => [p.name]),
  ]);
}

/**
 * Export a player list to JSON format
 */
export function exportToJSON(playerList: PlayerList): string {
  const json: ImportedPlayerList = {
    name: playerList.name,
    players: playerList.players.map((p) => p.name),
  };
  return JSON.stringify(json, null, 2);
}

/**
 * Download a file with the given content and filename
 */
export function downloadFile(content: string, filename: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

/**
 * Parse CSV content into an array of player names.
 * Supports both quoted RFC 4180 single-column exports and older one-name-per-line
 * exports where commas inside a name were written unquoted.
 */
export function parseCSV(content: string): string[] {
  const rows = parseCsvRows(content);
  if (rows.length === 0) return [];

  // Skip header if it exists
  const firstRow = rows[0].join(',').toLowerCase().trim();
  const startIndex = firstRow === 'name' ? 1 : 0;

  return rows
    .slice(startIndex)
    .map((row) => normalizeNameInput(row.join(',')))
    .filter((name) => name.length > 0);
}

/**
 * Parse JSON content into an ImportedPlayerList
 */
export function parseJSON(content: string): ImportedPlayerList {
  try {
    const parsed = JSON.parse(content) as Partial<ImportedPlayerList> | null;

    // Validate structure
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.name !== 'string') {
      throw new Error('Invalid JSON: missing or invalid "name" field');
    }

    const name = normalizeNameInput(parsed.name);
    if (!name) {
      throw new Error('Invalid JSON: missing or invalid "name" field');
    }

    if (!Array.isArray(parsed.players)) {
      throw new Error('Invalid JSON: missing or invalid "players" array');
    }

    // Ensure all players are strings and clamped to the shared name limit
    const players = parsed.players
      .map((p) => normalizeNameInput(String(p)))
      .filter((p) => p.length > 0);

    return { name, players };
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error('Invalid JSON format');
    }
    throw error;
  }
}

/**
 * Read a file as text
 */
export function readFileAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      if (e.target?.result && typeof e.target.result === 'string') {
        resolve(e.target.result);
      } else {
        reject(new Error('Failed to read file'));
      }
    };
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsText(file);
  });
}
