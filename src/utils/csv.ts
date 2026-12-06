export type CsvCell = string | number | boolean | null | undefined;

// The export is meant to be opened in a spreadsheet. Spreadsheets evaluate a
// cell that starts with = + - @, a tab or a carriage return as a formula, so a
// masterchain address such as -1:3333... or a base64 hash that starts with +
// would show an error, and a crafted value could run one. They also keep only
// 15 significant digits, so a 19-digit shard id, weight or amount would change.
// Such text cells get a leading apostrophe, which Excel reads as "this is
// text". This changes the bytes: a plain CSV reader, and some import settings,
// keep the apostrophe. Programs should read the API, not this file. Number
// cells are left alone.
function spreadsheetText(value: string): string {
  return /^[=+\-@\t\r]/.test(value) || /^\d{16,}$/.test(value) ? `'${value}` : value;
}

function cell(value: CsvCell): string {
  const rendered = value === null || value === undefined ? "" : typeof value === "string" ? spreadsheetText(value) : String(value);
  return /[",\r\n]/.test(rendered) ? `"${rendered.replaceAll('"', '""')}"` : rendered;
}

export function createCsv(headers: string[], rows: CsvCell[][]): string {
  return `\uFEFF${[headers, ...rows].map((row) => row.map(cell).join(",")).join("\r\n")}\r\n`;
}

export function downloadCsv(filename: string, headers: string[], rows: CsvCell[][]): void {
  const blob = new Blob([createCsv(headers, rows)], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename.endsWith(".csv") ? filename : `${filename}.csv`;
  anchor.click();
  URL.revokeObjectURL(url);
}
