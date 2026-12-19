import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resultUsd } from '../src/batch.js';
import { claudeStreamJson, harnessJson, opencodeNdjson } from '../src/parsers.js';
import { computeCost } from '../src/usage.js';
import { createUsageTracker } from '../src/ws-relay.js';

test('batch pricing refuses a report with an invalid cache breakdown', () => {
  const report = {
    input_tokens: 8, output_tokens: 2, cache_creation_input_tokens: 4,
    cache_creation: { ephemeral_1h_input_tokens: -1 },
  };
  assert.equal(resultUsd(report, { input: 1000, output: 1000, cacheWrite: 1000 }), null);
});

test('live usage does not keep another turn’s split when a report is malformed', () => {
  const tracker = createUsageTracker();
  tracker.onMessage({ usageMetadata: { promptTokenCount: 5, responseTokenCount: 2 }, serverContent: { turnComplete: true } });
  tracker.onMessage({ usageMetadata: { promptTokenCount: 8, responseTokenCount: -1 }, serverContent: { turnComplete: true } });
  // FAB-5758-UK (DeepSeek P10): the split is not kept, but the 7 tokens the first turn reported still count.
  assert.deepEqual(tracker.finalize(), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 7 });
  const none = createUsageTracker();
  none.onMessage({ usageMetadata: { promptTokenCount: 8, responseTokenCount: -1 }, serverContent: { turnComplete: true } });
  assert.equal(none.finalize(), null, 'no turn reported counts: unknown, the byte estimate');
});

test('CLI readers do not return coerced or partially malformed token counts', async () => {
  for (const [parse, line] of [
    [claudeStreamJson, { type: 'result', result: 'fixture', usage: { input_tokens: 8, output_tokens: -1 } }],
    [harnessJson, { type: 'result', result: 'fixture', stats: { models: { fixture: { tokens: { prompt: '8', candidates: 2 } } } } }],
  ]) {
    const events = await Array.fromAsync(parse([JSON.stringify(line)]));
    assert.equal(events.some((event) => event.type === 'usage' && event.usage != null), false);
  }
});

test('pricing refuses invalid canonical counts even when called outside the request funnel', () => {
  const priced = computeCost({
    usage: { input: 8, output: -1 }, kind: 'http', adapter: 'fixture', model: 'm',
    pricing: { 'fixture/m': { input: 1000, output: 1000 } },
  });
  assert.equal(priced.basis, 'unpriced');
  assert.equal(priced.usd, null);
});

test('the CLI parser keeps a total-only report without pricing zero as a known split', async () => {
  const events = await Array.fromAsync(opencodeNdjson([
    JSON.stringify({ type: 'step_finish', part: { tokens: { total: 42 } } }),
  ]));
  const usage = events.find((event) => event.type === 'usage').usage;
  assert.equal(usage.total, 42);
  const cost = computeCost({ kind: 'cli', usage });
  assert.equal(cost.basis, 'unpriced');
  assert.equal(cost.usd, null);
});
