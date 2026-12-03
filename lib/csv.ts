/**
 * Shared CSV serialization and parsing helpers.
 * Escapes delimiters, quotes, and line breaks per RFC 4180, and prefixes formula-like
 * text with a leading apostrophe so spreadsheet applications treat cell values literally.
 */

const FORMULA_START = /^(?:[=+\-@\t\r\n]|[ \t\r\n]+[=+\-@])/;
const NEEDS_QUOTES = /[",;\r\n\t]/;

export type CsvCellValue = string | number | null | undefined;

/** Serialize one CSV cell as literal text with RFC 4180 quoting and escaping. */
export function serializeCsvCell(value: CsvCellValue): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const literal = FORMULA_START.test(raw) ? `'${raw}` : raw;
  if (NEEDS_QUOTES.test(literal)) {
    return `"${literal.replace(/"/g, '""')}"`;
  }
  return literal;
}

/** Serialize one CSV row. */
export function serializeCsvRow(cells: readonly CsvCellValue[]): string {
  return cells.map(serializeCsvCell).join(',');
}

/** Serialize multiple CSV rows separated by LF. */
export function serializeCsv(rows: readonly (readonly CsvCellValue[])[]): string {
  return rows.map(serializeCsvRow).join('\n');
}

/** Parse RFC 4180 CSV text into rows of cell strings, handling quoted delimiters and line breaks. */
export function parseCsvRows(content: string): string[][] {
  const input = content.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      if (input[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  return rows;
}
