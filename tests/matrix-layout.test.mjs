import test from 'node:test';
import assert from 'node:assert/strict';
import { fitMatrixColumns } from '../public/matrix-layout.js';

const total = result => result.serviceWidth + result.settingWidths.reduce((sum, width) => sum + width, 0);

test('eleven Basic settings columns fill a wide window while Service stays fixed', () => {
  const minima = Object.freeze([184, 120, 184, 120, 184, 120, 144, 144, 144, 184, 120]);
  const result = fitMatrixColumns(2400, 200, minima);
  assert.equal(result.tableWidth, 2400); assert.equal(result.serviceWidth, 200); assert.equal(total(result), 2400);
  assert.equal(result.settingWidths.length, 11);
  const growth = result.settingWidths.map((width, index) => width - minima[index]);
  assert.ok(growth.every(amount => amount >= 0)); assert.ok(Math.max(...growth) - Math.min(...growth) <= 1);
});

test('a group with few fields expands only its setting columns', () => {
  assert.deepEqual(fitMatrixColumns(1600, 200, [120, 120]), { tableWidth: 1600, serviceWidth: 200, settingWidths: [700, 700] });
});

test('narrow windows retain usable column minima and overflow inside the table', () => {
  const result = fitMatrixColumns(640, 200, [184, 120, 144, 224]);
  assert.deepEqual(result, { tableWidth: 872, serviceWidth: 200, settingWidths: [184, 120, 144, 224] });
  assert.equal(total(result), result.tableWidth);
});

test('odd spare pixels are assigned from the first setting column without losing pixels', () => {
  const result = fitMatrixColumns(1003, 200, [120, 120, 120]);
  assert.deepEqual(result.settingWidths, [268, 268, 267]); assert.equal(total(result), 1003);
});

test('mobile Service width remains 160 pixels when setting minima require scrolling', () => {
  assert.deepEqual(fitMatrixColumns(390, 160, [120, 120]), { tableWidth: 400, serviceWidth: 160, settingWidths: [120, 120] });
});

test('available pixels round down while pinned and minimum widths round up without mutating input', () => {
  const minima = Object.freeze([119.1, 120.6]);
  assert.deepEqual(fitMatrixColumns(1003.9, 199.2, minima), { tableWidth: 1003, serviceWidth: 200, settingWidths: [401, 402] });
  assert.deepEqual(minima, [119.1, 120.6]);
});

test('invalid widths are rejected instead of coercing text, missing or nonfinite values', () => {
  for (const value of [NaN, Infinity, -Infinity, -1, '800', null, undefined]) assert.throws(() => fitMatrixColumns(value, 200, [120]), TypeError);
  for (const value of [NaN, Infinity, -Infinity, 0, -1, '200', null, undefined]) assert.throws(() => fitMatrixColumns(800, value, [120]), TypeError);
  for (const value of [null, {}, '120', [NaN], [Infinity], [0], [-1], ['120'], [undefined], Array(2)]) assert.throws(() => fitMatrixColumns(800, 200, value), TypeError);
  assert.throws(() => fitMatrixColumns(Number.MAX_SAFE_INTEGER + 1, 200, [120]), RangeError);
  assert.throws(() => fitMatrixColumns(800, Number.MAX_SAFE_INTEGER, [120]), RangeError);
});

test('no setting columns leaves a fixed Service column instead of stretching it', () => {
  assert.deepEqual(fitMatrixColumns(1600, 200, []), { tableWidth: 200, serviceWidth: 200, settingWidths: [] });
  assert.deepEqual(fitMatrixColumns(0, 160, []), { tableWidth: 160, serviceWidth: 160, settingWidths: [] });
});
