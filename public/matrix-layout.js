// Allocate table pixels without changing the pinned Service column.
export function fitMatrixColumns(availableWidth, serviceWidth, minimumWidths) {
  if (!Number.isFinite(availableWidth) || availableWidth < 0) throw new TypeError('Available width must be a finite nonnegative number');
  if (!Number.isFinite(serviceWidth) || serviceWidth <= 0) throw new TypeError('Service width must be a finite positive number');
  if (!Array.isArray(minimumWidths) || Array.from(minimumWidths).some(width => !Number.isFinite(width) || width <= 0)) throw new TypeError('Setting minimum widths must be finite positive numbers');

  const available = Math.floor(availableWidth), pinned = Math.ceil(serviceWidth), minima = minimumWidths.map(Math.ceil);
  const minimumTableWidth = minima.reduce((sum, width) => sum + width, pinned);
  if (!Number.isSafeInteger(pinned) || !Number.isSafeInteger(minimumTableWidth) || (minima.length && !Number.isSafeInteger(available))) throw new RangeError('Table widths must fit within safe integer pixels');
  if (!minima.length) return { tableWidth: pinned, serviceWidth: pinned, settingWidths: [] };

  const tableWidth = Math.max(available, minimumTableWidth), extra = tableWidth - minimumTableWidth;
  const share = Math.floor(extra / minima.length), remainder = extra % minima.length;
  return { tableWidth, serviceWidth: pinned, settingWidths: minima.map((width, index) => width + share + (index < remainder ? 1 : 0)) };
}
