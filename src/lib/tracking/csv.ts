/**
 * One CSV cell. Patient text is untrusted: a name such as `=HYPERLINK(…)`
 * must open in Excel as text, not run. A plain `+91…` number is left alone.
 */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  let text = String(value)
  if (/^[\s]*[=+\-@]/.test(text) && !/^[+-]?\d+(\.\d+)?$/.test(text)) text = `'${text}`
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

export function toCsv(columns: readonly string[], rows: readonly Record<string, unknown>[]): string {
  const lines = [columns.join(','), ...rows.map((row) => columns.map((c) => csvCell(row[c])).join(','))]
  // The mark makes Excel read Hindi and other non-Latin names correctly.
  return `\uFEFF${lines.join('\r\n')}\r\n`
}
