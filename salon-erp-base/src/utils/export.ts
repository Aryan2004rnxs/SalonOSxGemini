/**
 * Generates and triggers a browser CSV file download.
 *
 * @param filename - Target filename (e.g., 'attendance_report.csv')
 * @param headers - Array of column header titles
 * @param rows - 2D array of string/number values
 */
export function exportToCSV(filename: string, headers: string[], rows: (string | number)[][]): void {
  const escapeCell = (val: string | number): string => {
    const str = String(val ?? '');
    if (str.includes(',') || str.includes('"') || str.includes('\n')) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };

  const csvLines: string[] = [];
  csvLines.push(headers.map(escapeCell).join(','));

  for (const row of rows) {
    csvLines.push(row.map(escapeCell).join(','));
  }

  const csvString = csvLines.join('\n');
  const blob = new Blob([csvString], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);

  const link = document.createElement('a');
  link.href = url;
  link.setAttribute('download', filename);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
