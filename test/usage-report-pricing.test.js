/**
 * A report prices every row of the log. What it does with the price table must not be done again for each
 * row: a table of a few hundred entries read once per row held the gateway for minutes on a large log.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UsageLog, matchPrice } from '../src/usage.js';

const NOW = Date.parse('2026-12-24T15:00:00Z');
const rate = (n) => ({ input: n, output: 2 * n, cacheRead: n / 10, cacheWrite: n });

/** `n` prices, those of the log's own models last. */
function prices(n) {
  const out = {};
  for (let i = 0; i < n; i++) out[`other${i}/model-${i}*`] = rate(1 + (i % 7));
  for (let i = 0; i < 5; i++) out[`src${i}/m${i}`] = rate(i + 1);
  out['src9/*'] = null; // a price taken away
  return out;
}

function writeLog(t, rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keysmith-report-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const lines = [];
  for (let i = 0; i < rows; i++) {
    const s = i % 10;
    const usage = { input: 1000 + (i % 90), output: i % 40, cacheRead: i % 3 ? 0 : 100, cacheWrite: 0 };
    const cost = [{ usd: 0.001, basis: 'metered' }, { usd: null, basis: 'unpriced' }, { usd: 0, basis: 'subscription' }][i % 3];
    lines.push(JSON.stringify({ ts: new Date(NOW - (rows - i) * 1000).toISOString(), key: `fp:0000000${i % 4}`, adapter: `src${s}`, kind: 'http', model: `src${s}/m${s}`, status: 'ok', ms: i % 900, usage, cost }));
  }
  const file = path.join(dir, 'usage.jsonl');
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

/** The table, counting how often it is gone through from end to end. */
function counted(table) {
  const seen = { walks: 0 };
  return { seen, pricing: new Proxy(table, { ownKeys: (o) => { seen.walks++; return Reflect.ownKeys(o); } }) };
}

const report = (file, pricing, fromDays) => new UsageLog(file, { pricing, now: () => NOW }).query({ by: ['adapter', 'model'], now: NOW, fromDays });

test('a report goes through the price table a fixed number of times, however many rows it prices', (t) => {
  for (const fromDays of [true, false]) {
    const walks = [200, 2000].map((rows) => {
      const { seen, pricing } = counted(prices(300));
      const file = writeLog(t, rows);
      report(file, pricing, fromDays);
      const ms = [0, 300, 1000].map((n) => { // a plain table: the counting one is slower to read
        const table = prices(n);
        const t0 = performance.now();
        report(file, table, fromDays);
        return `${n} prices ${(performance.now() - t0).toFixed(0)} ms`;
      });
      t.diagnostic(`fromDays ${fromDays}, ${rows} rows: ${seen.walks} walks of the table; ${ms.join(', ')}`);
      return seen.walks;
    });
    assert.ok(walks[1] <= walks[0] + 2, `${walks[0]} walks for 200 rows, ${walks[1]} for 2000`);
  }
});

test('a lookup inside a report finds what one outside it finds, with any table or none', (t) => {
  const file = writeLog(t, 20);
  const asks = [];
  for (const model of ['src1/m1', 'm1', 'src1/deep/m1', 'claude-opus-4-5', 'none', '', null, undefined]) {
    for (const adapter of ['src1', 'src9', 'other1', '', null, undefined]) {
      for (const opts of [undefined, {}, { anyAdapter: true }, { namedOnly: true }, { upstreamModel: 'm1' }, { upstreamModel: 'model-1x', anyAdapter: true }]) asks.push([adapter, model, opts]);
    }
  }
  for (const pricing of [prices(5), {}, null, undefined]) {
    const all = () => asks.map((ask) => matchPrice(pricing, ...ask));
    const outside = all();
    let inside = null;
    const log = new UsageLog(file, { now: () => NOW });
    log.pricing = pricing;
    log.query({ filter: () => { inside ??= [all(), all()]; return true; } }); // asked twice: the second is a kept answer
    assert.deepEqual(inside, [outside, outside]);
  }
});

test('a changed price counts in the next report and in the next lookup', (t) => {
  const file = writeLog(t, 300);
  const pricing = prices(3);
  const before = report(file, pricing, true);
  assert.deepEqual(report(file, pricing, false).totals, before.totals, 'both ways of reading price alike');
  pricing['src1/m1'].input *= 10;
  const after = report(file, pricing, true);
  assert.ok(after.totals.meteredUsd > before.totals.meteredUsd);
  assert.deepEqual(report(file, structuredClone(pricing), true).totals, after.totals);
  assert.equal(matchPrice(pricing, 'src1', 'src1/m1').input, 20);
  delete pricing['src1/m1'];
  assert.equal(matchPrice(pricing, 'src1', 'src1/m1'), null);
});
