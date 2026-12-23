import type { AuditEntry } from './audit';

/** Audit export formats. A new one is a single entry in `exportFormats`. */
export interface ExportFormat {
  id: string;
  contentType: string;
  render(entries: AuditEntry[]): string;
}

/** Spreadsheets run a cell that starts with one of these as a formula (also the full-width forms). */
const FORMULA = /^\s*[=+\-@＝＋－＠]|^[\t\r\n]/;

export function csvCell(value: unknown): string {
  const s = value === null || value === undefined ? '' : String(value).replaceAll('\0', '');
  return `"${(FORMULA.test(s) ? `'${s}` : s).replaceAll('"', '""')}"`;
}

const CSV_COLUMNS: Array<[string, (e: AuditEntry) => unknown]> = [
  ['id', (e) => e.id],
  ['time', (e) => e.at],
  ['person', (e) => e.person],
  ['agent', (e) => e.agent],
  ['kind', (e) => e.kind],
  ['status', (e) => e.outcome],
  ['subject', (e) => e.subject],
  ['topic', (e) => e.topic],
  ['detail', (e) => e.detail],
  ['receipt', (e) => e.receipt],
  ['private', (e) => (e.redacted ? 'yes' : '')],
  ['payload', (e) => (e.redacted ? '' : JSON.stringify(e.payload))],
];

export const exportFormats: ExportFormat[] = [
  {
    id: 'csv',
    contentType: 'text/csv; charset=utf-8',
    // The byte-order mark makes Excel read it as UTF-8.
    render: (entries) => `﻿${[CSV_COLUMNS.map(([name]) => csvCell(name)), ...entries.map((e) => CSV_COLUMNS.map(([, of]) => csvCell(of(e))))].map((row) => row.join(',')).join('\r\n')}\r\n`,
  },
  { id: 'json', contentType: 'application/json; charset=utf-8', render: (entries) => JSON.stringify(entries, null, 2) },
];
