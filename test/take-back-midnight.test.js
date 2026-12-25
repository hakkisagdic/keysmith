/**
 * A request that never left is taken back from its source's counts (`CatalogueLimiter.takeBack`), also when midnight
 * has passed since it was counted: from the day it was counted on, and no row of the present day changes. The clock
 * is fake and TZ is set; the data is in a temp folder.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CatalogueLimiter, loadCatalogue } from '../src/catalogue.js';
import { UsageLog } from '../src/usage.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-take-back-'));
const zone = process.env.TZ;
process.env.TZ = 'Europe/Istanbul'; // UTC+3 all year: local midnight is 21:00 UTC
after(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
  fs.rmSync(dir, { recursive: true, force: true });
});

const BEFORE = Date.parse('2026-12-21T20:59:59Z'); // 23:59:59 local on the 21st
const AFTER = Date.parse('2026-12-21T21:00:01Z'); // 00:00:01 local on the 22nd, still the 21st in UTC

let n = 0;
/** Sources with 10 requests a day each, by id and day boundary. */
function rig(boundaries) {
  const file = path.join(dir, `catalogue-${++n}.json`);
  const sources = Object.entries(boundaries).map(([id, dayBoundary]) => ({ id, reach: { keysmith: id }, limits: { requestsPerDay: 10 }, dayBoundary, models: [] }));
  fs.writeFileSync(file, JSON.stringify({ version: 1, sources }));
  const clock = { t: BEFORE };
  const usage = new UsageLog(path.join(dir, `usage-${n}.jsonl`), { now: () => clock.t });
  const limiter = new CatalogueLimiter({ catalogue: loadCatalogue(file, { log: () => {} }), now: () => clock.t });
  const warnings = [];
  limiter.reportDailyQuota(usage, (line) => warnings.push(line));
  return {
    clock,
    limiter,
    warnings,
    ask: (id, times = 1) => Array.from({ length: times }, () => limiter.admit(id)),
    /** Each source's requests of its day, as `keysmith usage` shows them. */
    view: async () => {
      await limiter.dailyQuota.flush();
      return Object.fromEntries(usage.sourceDailySummary(loadCatalogue(file).get()).map((r) => [r.adapter, r.requests.used]));
    },
  };
}

test('taken back after midnight: the other source keeps its row and its warning mark, and the new day of its own source is left alone', async () => {
  const { clock, limiter, warnings, ask, view } = rig({ a: 'local', b: 'local' });
  const [first, second] = ask('a', 2);
  clock.t = AFTER;
  ask('b', 8);
  assert.deepEqual(await view(), { a: 0, b: 8 });
  assert.equal(warnings.length, 1, '80 % of the cap');

  limiter.takeBack('a', first);
  assert.deepEqual(await view(), { a: 0, b: 8 });
  ask('b');
  assert.deepEqual(await view(), { a: 0, b: 9 });
  assert.equal(warnings.length, 1, 'the same warning is not given twice in a day');

  ask('a');
  limiter.takeBack('a', second);
  assert.deepEqual(await view(), { a: 1, b: 9 });
  assert.equal(limiter.state.get('a').dayCount, 1);
});

test('taken back after local midnight, on a source whose UTC day goes on: its count goes down, and the local source keeps its row', async () => {
  const { clock, limiter, ask, view } = rig({ u: 'utc', l: 'local' });
  const [first] = ask('u', 2);
  clock.t = AFTER;
  ask('l', 3);
  limiter.takeBack('u', first);
  assert.deepEqual(await view(), { u: 1, l: 3 });
  assert.equal(limiter.state.get('u').dayCount, 1);
});
