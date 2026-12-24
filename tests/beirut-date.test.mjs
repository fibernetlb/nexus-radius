import test from 'node:test';
import assert from 'node:assert/strict';
import {beirutStamp,beirutInstant,beirutInput} from '../public/beirut-date.js';
test('Beirut calendar dates and winter and summer clocks',()=>{
 assert.equal(beirutStamp('2027-01-05T10:00:00Z'),'05/01/2027\u00a012:00');
 assert.equal(beirutStamp('2026-07-01T21:04:59Z'),'02/07/2026\u00a000:04');
 assert.equal(beirutStamp('2026-12-31'),'31/12/2026');
});
test('Beirut local input preserves instants',()=>{
 assert.equal(beirutInstant('2027-01-05T12:00'),'2027-01-05T10:00:00.000Z');
 const iso='2026-07-01T21:04:59.123Z';
 assert.equal(beirutInstant(beirutInput(iso)),iso);
});
