/**
 * One CSV cell. Text starting with = + - @ (or a tab / return) would run as a
 * formula when the file is opened in a spreadsheet, and these values are typed
 * by the public, so it gets a leading apostrophe. Plain "+234…" phone numbers
 * are left as they are.
 */
export function csvCell(value: string | null | undefined): string {
  let text = value ?? "";
  if (/^[=+\-@\t\r]/.test(text) && !/^\+\d+$/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** A whole file, with the byte-order mark Excel needs to read accents. */
export function toCsv(header: string[], rows: (string | null | undefined)[][]): string {
  return "\uFEFF" + [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}
