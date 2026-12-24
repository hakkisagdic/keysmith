/**
 * The usage contract (src/leg-usage.js): what each provider report becomes, that adding never loses or
 * invents a token, what a row stores, and that the limits read old rows exactly as before. C1 to C32 are
 * the case numbers of the contract's design (FAB-5758). Every report here is made by hand.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as L from '../src/leg-usage.js';
import { forgetSecrets, registerSecrets } from '../src/redact.js';
import { rowTokens, sourceTokens } from '../src/quota.js';
import * as U from '../src/usage.js';

const { fromProvider, unknownUsage, zeroUsage, usageOf, usageOfEvent, mergeReports, sumUsage, lessUsage, kindOf, tokensOf, costOf, savingsOf } = L;
const { rowFields, settleRow, rowParts, rowCounts, limitTokens, limitTokensBySource } = L;

const c = (input, output, more = {}) => ({ input, output, cacheRead: 0, cacheWrite: 0, ...more });
const Z = c(0, 0);
const WHY = 'FAKE reason';
const BAD = 'a token count was malformed';
const SILENT = 'no token counts were reported';
const ONLY = 'only a total was reported';
const PART = 'some tokens were reported only as a total';
const RATES = { input: 1000, output: 500 };
const INC = { cacheInclusive: true };

/* ------------------------------------------------------------------ intake */

const INTAKE = {
  openai: [
    ['full split', { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 }, c(20, 5, INC)],
    ['the Responses names', { input_tokens: 20, output_tokens: 5 }, c(20, 5, INC)],
    ['C19 cache and reasoning', { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 40 }, completion_tokens_details: { reasoning_tokens: 8 } }, c(100, 20, { cacheRead: 40, reasoning: 8, ...INC })],
    ['uncached input with the cache beside it', { input_tokens: 60, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 10 }, c(100, 20, { cacheRead: 30, cacheWrite: 10 })],
    ['a zero detail does not hide that cache', { input_tokens: 60, output_tokens: 20, input_tokens_details: { cached_tokens: 0 }, cache_read_input_tokens: 40 }, c(100, 20, { cacheRead: 40 })],
    ['a cache detail says the input holds it', { input_tokens: 100, output_tokens: 20, input_tokens_details: { cached_tokens: 40 }, cache_read_input_tokens: 40 }, c(100, 20, { cacheRead: 40, ...INC })],
    ['a cache-write detail says so too', { input_tokens: 100, output_tokens: 20, input_tokens_details: { cache_write_tokens: 40 }, cache_creation_input_tokens: 40 }, c(100, 20, { cacheWrite: 40, ...INC })],
    ['a 1-hour write alone is beside the input', { input_tokens: 60, output_tokens: 20, cache_creation: { ephemeral_1h_input_tokens: 30 } }, c(90, 20, { cacheWrite: 30, cacheWrite1h: 30 })],
    ['a malformed cache beside the input does not say the input holds it', { input_tokens: 60, output_tokens: 20, cache_read_input_tokens: -4 }, c(60, 20, { reason: BAD })],
    ['one side', { prompt_tokens: 20 }, c(20, 0, INC)],
    ['one side null', { prompt_tokens: 20, completion_tokens: null }, c(20, 0, INC)],
    ['one side and a total', { prompt_tokens: 20, total_tokens: 25 }, c(20, 0, { unsplit: 5, ...INC })],
    ['total only', { total_tokens: 40 }, c(0, 0, { unsplit: 40 })],
    ['a total beside a full split is ignored', { prompt_tokens: 20, completion_tokens: 5, total_tokens: 90 }, c(20, 5, INC)],
    ['zeros and a total', { prompt_tokens: 0, completion_tokens: 0, total_tokens: 40 }, c(0, 0, { unsplit: 40, ...INC })],
    ['C21 zeros are a known zero', { prompt_tokens: 0, completion_tokens: 0 }, c(0, 0, INC)],
    ['null counts', { input_tokens: null, output_tokens: null }, c(0, 0, { reason: 'the token counts were null' })],
    ['C25 negative', { input_tokens: 8, output_tokens: -1 }, c(8, 0, { reason: BAD, ...INC })],
    ['C26 all malformed, a total', { input: 'x', output: -1, total: 40 }, c(0, 0, { unsplit: 40, reason: BAD })],
    ['NaN', { prompt_tokens: NaN, completion_tokens: 5 }, c(0, 5, { reason: BAD })],
    ['text', { prompt_tokens: 'many', completion_tokens: 5 }, c(0, 5, { reason: BAD })],
    ['digit strings', { prompt_tokens: '20', completion_tokens: '5' }, c(20, 5, INC)],
    ['nothing in it', {}, null],
    ['not an object', 'FAKE', c(0, 0, { reason: 'the usage report could not be read' })],
    ['the unknown marker', { prompt_tokens: 0, completion_tokens: 0, keysmith_usage: 'unknown', reason: WHY }, c(0, 0, { reason: WHY, ...INC })],
    ['the unknown marker keeps counts beside it', { prompt_tokens: 20, completion_tokens: 5, keysmith_usage: 'unknown', reason: WHY }, c(20, 5, { reason: WHY, ...INC })],
    ['the unknown marker with a cost', { keysmith_usage: 'unknown', reason: WHY, cost: 0.02 }, c(0, 0, { costUsd: 0.02, reason: WHY }), true],
    ['a cost alone', { cost: 0.02 }, c(0, 0, { costUsd: 0.02, reason: SILENT }), true],
    ['a cost nobody asked for', { prompt_tokens: 1, completion_tokens: 1, cost: 0.02 }, c(1, 1, INC)],
    ['cost 0 is a real zero', { prompt_tokens: 1, completion_tokens: 1, cost: 0 }, c(1, 1, { costUsd: 0, ...INC }), true],
    ['cost as a numeric text', { prompt_tokens: 1, completion_tokens: 1, cost: '2.5e-2' }, c(1, 1, { costUsd: 0.025, ...INC }), true],
    ['cost as words', { prompt_tokens: 1, completion_tokens: 1, cost: 'cheap' }, c(1, 1, INC), true],
  ],
  anthropic: [
    ['C20 the cache is added', { input_tokens: 60, output_tokens: 20, cache_read_input_tokens: 40 }, c(100, 20, { cacheRead: 40 })],
    ['a 1-hour write', { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 50, cache_creation: { ephemeral_1h_input_tokens: 30 } }, c(60, 1, { cacheWrite: 50, cacheWrite1h: 30 })],
    ['message_delta nulls set no reason', { input_tokens: null, cache_read_input_tokens: null, output_tokens: 20 }, c(0, 20)],
    ['the first 0/0 frame', { input_tokens: 0, output_tokens: 0 }, Z],
    ['a malformed cache', { input_tokens: 60, output_tokens: 20, cache_read_input_tokens: -4 }, c(60, 20, { reason: BAD })],
    ['a malformed cache, and a total that holds it', { input_tokens: 60, output_tokens: 20, cache_creation_input_tokens: -4, total_tokens: 120 }, c(60, 20, { unsplit: 40, reason: BAD })],
  ],
  harness: [
    ['full split', { inputTokens: 20, outputTokens: 5, cacheReadTokens: 8, reasoningTokens: 2 }, c(20, 5, { cacheRead: 8, reasoning: 2 })],
    ['Codex: the cached tokens are in the input, once', { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20, reasoning_output_tokens: 8 }, c(100, 20, { cacheRead: 40, reasoning: 8 })],
    ['nested cache', { input: 20, output: 5, cache: { read: 8, write: 1 } }, c(20, 5, { cacheRead: 8, cacheWrite: 1 })],
    ['total only', { total: 40 }, c(0, 0, { unsplit: 40 })],
    ['C22 all zeros', { input: 0, output: 0, total: 0 }, null],
    ['negative', { input: 8, output: -1 }, c(8, 0, { reason: BAD })],
    ['not an object', 7, null],
  ],
  'harness-exclusive': [
    ['the cache is added', { input_tokens: 7, output_tokens: 1, cache_read_input_tokens: 5000, cache_creation_input_tokens: 1001 }, c(6008, 1, { cacheRead: 5000, cacheWrite: 1001 })],
    ['all zeros', { input_tokens: 0, output_tokens: 0 }, null],
    ['zeros with a marker stay unknown', { input_tokens: 0, output_tokens: 0, keysmith_usage: 'unknown', reason: WHY }, c(0, 0, { reason: WHY })],
  ],
  'gemini-stats': [
    ['thoughts are output', { prompt: 100, input: 60, cached: 40, candidates: 10, thoughts: 5, total: 115 }, c(100, 15, { cacheRead: 40, reasoning: 5 })],
    ['total only', { total: 30 }, c(0, 0, { unsplit: 30 })],
    ['all zeros', { prompt: 0, candidates: 0, total: 0 }, null],
    ['tool prompts are input', { prompt: 100, candidates: 10, thoughts: 5, tool: 20, total: 135 }, c(120, 15, { reasoning: 5 })],
    ['tool prompts without a total', { prompt: 100, candidates: 10, tool: 20 }, c(120, 10)],
    ['tool prompts, and a total that holds more', { prompt: 100, candidates: 10, tool: 20, total: 137 }, c(120, 10, { unsplit: 7 })],
    ['tool prompts the total shows to be in the prompt', { prompt: 100, candidates: 10, tool: 20, total: 110 }, c(100, 10)],
    ['a total below the split proves nothing', { prompt: 100, candidates: 10, tool: 20, total: 50 }, c(120, 10)],
    ['malformed tool prompts', { prompt: 100, candidates: 10, tool: -1 }, c(100, 10, { reason: BAD })],
    ['malformed tool prompts, and a total that holds them', { prompt: 100, candidates: 10, tool: -1, total: 200 }, c(100, 10, { unsplit: 90, reason: BAD })],
    ['malformed thoughts, and a total that holds them', { prompt: 100, candidates: 10, thoughts: -1, total: 115 }, c(100, 10, { unsplit: 5, reason: BAD })],
    ['no tool prompts: the total is ignored', { prompt: 100, candidates: 10, tool: 0, total: 200 }, c(100, 10)],
  ],
  'gemini-live': [
    ['a turn', { promptTokenCount: 30, responseTokenCount: 10, totalTokenCount: 40 }, c(30, 10)],
    ['thoughts are output', { promptTokenCount: 30, candidatesTokenCount: 10, thoughtsTokenCount: 5 }, c(30, 15, { reasoning: 5 })],
    ['total only', { totalTokenCount: 40 }, c(0, 0, { unsplit: 40 })],
    ['tool prompts are input', { promptTokenCount: 30, responseTokenCount: 10, toolUsePromptTokenCount: 8, totalTokenCount: 50 }, c(38, 10, { unsplit: 2 })],
    ['zeros are known', { promptTokenCount: 0, responseTokenCount: 0 }, Z],
  ],
};

for (const [dialect, rows] of Object.entries(INTAKE)) {
  test(`fromProvider reads ${dialect}`, () => {
    for (const [name, raw, want, reportsCost] of rows) assert.deepEqual(fromProvider(raw, { dialect, reportsCost }), want, name);
    assert.equal(fromProvider(null, { dialect }), null);
  });
}

const NAMES = {
  openai: ['prompt_tokens', 'completion_tokens', 'total_tokens'],
  anthropic: ['input_tokens', 'output_tokens', 'total_tokens'],
  harness: ['inputTokens', 'outputTokens', 'total'],
  'harness-exclusive': ['input_tokens', 'output_tokens', 'total_tokens'],
  'gemini-stats': ['prompt', 'candidates', 'total'],
  'gemini-live': ['promptTokenCount', 'responseTokenCount', 'totalTokenCount'],
};

test('every dialect follows the same rules for one count, a total, a marker and a cost', () => {
  for (const [dialect, [i, o, t]] of Object.entries(NAMES)) {
    const is = (raw, want, name) => {
      const { cacheInclusive, ...got } = fromProvider(raw, { dialect, reportsCost: true });
      assert.deepEqual(got, want, `${dialect}: ${name}`);
    };
    const marker = { keysmith_usage: 'unknown', reason: WHY };
    is({ [i]: 20, [o]: 5 }, c(20, 5), 'full split');
    is({ [i]: 20, [o]: 5, [t]: 90 }, c(20, 5), 'total beside a split');
    is({ [i]: 20 }, c(20, 0), 'input only');
    is({ [o]: 5 }, c(0, 5), 'output only');
    is({ [t]: 40 }, c(0, 0, { unsplit: 40 }), 'total only');
    is({ [i]: '20', [o]: '5' }, c(20, 5), 'digit strings');
    for (const bad of [-1, NaN, 'many', {}]) is({ [i]: 20, [o]: bad }, c(20, 0, { reason: BAD }), `malformed: ${bad}`);
    is({ [i]: null, [o]: null }, c(0, 0, { reason: 'the token counts were null' }), 'null counts');
    is(marker, c(0, 0, { reason: WHY }), 'marker');
    is({ ...marker, cost: 0.02 }, c(0, 0, { costUsd: 0.02, reason: WHY }), 'marker and cost');
    is({ [i]: 20, [o]: 5, cost: 0 }, c(20, 5, { costUsd: 0 }), 'cost 0');
    is({ [i]: 20, [o]: 5, cost: 'cheap' }, c(20, 5), 'cost as text');
  }
});

test('a reason is redacted before it is cut at 200 characters', () => {
  assert.equal(unknownUsage('FAKE '.repeat(100)).reason.length, 200);
  const key = 'ks_' + 'FAKE'.repeat(8);
  const { reason } = fromProvider({ keysmith_usage: 'unknown', reason: `refused ${key}` }, { dialect: 'openai' });
  assert.ok(reason.startsWith('refused ') && !reason.includes(key) && !reason.includes('FAKEFAKE'), 'the key is gone');
  assert.ok(!unknownUsage(`${'x '.repeat(95)}${key}`).reason.includes('ks_FAKE'), 'also a key that the cut would split');
  assert.equal(unknownUsage('  ').reason, SILENT, 'an unknown value always has a reason');
  assert.deepEqual(unknownUsage(WHY, { costUsd: 0.02 }), c(0, 0, { costUsd: 0.02, reason: WHY }));
});

test('C18: Gemini stats of two models, one with only a total, add up', () => {
  const read = (raw) => fromProvider(raw, { dialect: 'gemini-stats' });
  const u = sumUsage(read({ prompt: 100, cached: 40, candidates: 10, thoughts: 5 }), read({ total: 30 }));
  assert.deepEqual(u, c(100, 15, { cacheRead: 40, reasoning: 5, unsplit: 30 }));
  assert.equal(tokensOf(u), 145);
});

test('a value is frozen, apart from its source, and passes the door as itself', () => {
  const raw = { prompt_tokens: 20, completion_tokens: 5 };
  const u = fromProvider(raw, { dialect: 'openai' });
  raw.prompt_tokens = 900;
  assert.throws(() => { u.input = 1; }, TypeError);
  assert.equal(u.input, 20);
  assert.equal(usageOf(u), u);
  assert.equal(usageOf(null), null);
  assert.deepEqual(usageOf({ input: 3, output: -4, cacheRead: 1 }), c(3, 0, { cacheRead: 1, reason: BAD }));
  assert.deepEqual(usageOf({ input: 3, output: null }), c(3, 0, { reason: BAD }), 'a canonical count is never null');
  assert.deepEqual(usageOf({ input: 0, output: 0, total: 40 }), Z, 'a total is a name of the providers, not a canonical count');
  assert.deepEqual(usageOf({ input: 0, output: 0, unsplit: -5 }), c(0, 0, { reason: BAD }), 'a malformed count is not a zero');
  assert.deepEqual(usageOf({ unsplit: -5, total: 40 }), c(0, 0, { reason: BAD }));
  assert.deepEqual(usageOf({ unsplit: 0 }), Z);
  assert.deepEqual(usageOf({ input: 3, output: 1, cacheRead: null }), c(3, 1, { reason: BAD }));
  assert.deepEqual(usageOf({ input: 3, output: 4, total: 40 }), c(3, 4));
  const hidden = Object.defineProperties({ input: 9, output: 1 }, { total: { value: 10 }, cacheInclusive: { value: true } });
  assert.deepEqual(usageOf(hidden), c(9, 1, INC));
  assert.deepEqual(usageOfEvent({ type: 'usage', usage: { input: 3, output: 4 } }), c(3, 4));
  assert.deepEqual(usageOfEvent({ type: 'usage_unknown', reason: WHY }), c(0, 0, { reason: WHY }));
  assert.equal(usageOfEvent({ type: 'delta', text: 'x' }), null);
});

/* ----------------------------------------------------------------- algebra */

const NUMS = [0, 1, 7, 40];
const VALUES = [null, unknownUsage(WHY), unknownUsage('another FAKE reason', { costUsd: 0.2 }), usageOf(c(3, 1, { costUsdMin: 0.3 })), usageOf(c(3, 1, { costUsdMin: 0 }))];
const named = (u) => u?.costUsd ?? u?.costUsdMin;
for (const input of NUMS) for (const output of NUMS) for (const unsplit of NUMS) for (const reason of ['', WHY]) {
  VALUES.push(usageOf({ input, output, unsplit, cacheRead: Math.min(input, 5), reason, ...(unsplit === 7 ? { costUsd: 0.1 } : {}) }));
}

test('sumUsage keeps every token and mark in any order and grouping, and a cost only when it is whole', () => {
  const unpriced = (u) => u?.costUsdMin !== undefined || ((tokensOf(u) > 0 || Boolean(u?.reason)) && u.costUsd === undefined);
  for (const [i, a] of VALUES.entries()) for (const [j, b] of VALUES.entries()) {
    const s = sumUsage(a, b);
    assert.equal(tokensOf(s), tokensOf(a) + tokensOf(b));
    assert.equal(named(s) ?? 0, L.roundUsd((named(a) ?? 0) + (named(b) ?? 0)), 'what was named is never lost');
    if (unpriced(a) || unpriced(b)) assert.equal(s.costUsd, undefined, 'a part without a cost is not free');
    else assert.equal(s?.costUsd ?? 0, L.roundUsd((a?.costUsd ?? 0) + (b?.costUsd ?? 0)));
    assert.equal(s?.reason, a?.reason ?? b?.reason);
    const d = VALUES[(i * 7 + j) % VALUES.length];
    assert.deepEqual(sumUsage(s, d), sumUsage(a, sumUsage(b, d)));
    assert.equal(tokensOf(sumUsage(b, a)), tokensOf(s));
  }
});

test('mergeReports takes the larger report of one run, the same from both sides', () => {
  for (const a of VALUES) {
    assert.deepEqual(mergeReports(a, a), a);
    for (const b of VALUES) {
      const m = mergeReports(a, b);
      assert.deepEqual(m, mergeReports(b, a));
      assert.ok(tokensOf(m) >= Math.max(tokensOf(a), tokensOf(b)));
      assert.equal(Boolean(m?.reason), Boolean(a?.reason || b?.reason), 'a mark of either report stays');
      assert.equal(named(m) ?? 0, Math.max(named(a) ?? 0, named(b) ?? 0), 'one run costs what its larger report says, not both');
    }
  }
  const total = usageOf({ input: 0, output: 0, unsplit: 40 });
  const split = usageOf({ input: 30, output: 10 });
  assert.deepEqual(mergeReports(total, split), c(30, 10), 'C27');
  assert.deepEqual(mergeReports(split, total), c(30, 10), 'C27, the other way round');
  const bad = fromProvider({ output_tokens: -1 }, { dialect: 'anthropic' });
  assert.deepEqual(mergeReports(split, bad), c(30, 10, { reason: BAD }), 'a good first frame, a malformed last one');
  assert.equal(kindOf(mergeReports(split, bad)), 'partial');
  assert.deepEqual(mergeReports(zeroUsage(), unknownUsage(WHY)), c(0, 0, { reason: WHY }));
});

test('lessUsage gives what was added since, never a token twice', () => {
  for (const a of VALUES) for (const b of VALUES) assert.equal(tokensOf(lessUsage(sumUsage(a, b), b)), tokensOf(a));
  assert.deepEqual(lessUsage(c(30, 10, { cacheRead: 5 }), c(20, 10)), c(10, 0, { cacheRead: 5 }));
  assert.equal(lessUsage(c(30, 10), c(30, 10)), null);
  assert.equal(lessUsage(null, c(30, 10)), null);
  assert.equal(lessUsage(c(30, 10), usageOf({ unsplit: 40 })), null, 'the split of a total counted before');
  assert.equal(lessUsage(c(30, 10, { cacheRead: 20, cacheWrite: 5, reasoning: 4 }), usageOf({ unsplit: 40 })), null, 'nor its cache and reasoning');
  assert.deepEqual(lessUsage(c(60, 10, { cacheRead: 50 }), usageOf({ unsplit: 40 })), c(20, 10, { cacheRead: 20 }));
  assert.equal(tokensOf(lessUsage(usageOf({ unsplit: 60 }), c(30, 10))), 20);
  assert.deepEqual(lessUsage(unknownUsage(WHY), c(30, 10)), c(0, 0, { reason: WHY }));
});

test('costUsdMin: what some runs named, a lower bound that is never too high', () => {
  const min = (costUsdMin) => usageOf(c(20, 5, { costUsdMin }));
  const whole = (costUsd) => usageOf(c(20, 5, { costUsd }));
  const bare = usageOf(c(6, 2));
  for (const s of [sumUsage(whole(0.25), bare), sumUsage(bare, whole(0.25))]) assert.deepEqual(s, c(26, 7, { costUsdMin: 0.25 }));
  assert.deepEqual(sumUsage(whole(0), bare), c(26, 7, { costUsdMin: 0 }), 'a named 0 is a bound too');
  assert.deepEqual(sumUsage(min(0.25), whole(0.5)), c(40, 10, { costUsdMin: 0.75 }));
  assert.deepEqual(usageOf(c(1, 1, { costUsd: 0.5, costUsdMin: 0.25 })), c(1, 1, { costUsd: 0.5 }), 'never both');
  assert.deepEqual(mergeReports(min(0.25), min(0.5)), min(0.5));
  assert.deepEqual(mergeReports(min(0.25), whole(0.5)), whole(0.5));
  assert.deepEqual(mergeReports(whole(0.25), min(0.5)), min(0.5), 'a cost below the bound is not the whole');
  const more = (u) => c(40, 10, u);
  const late = c(20, 5, { costUsdMin: 0, reason: 'a cost was named for tokens that were reported before' });
  assert.deepEqual(lessUsage(more({ costUsdMin: 0.75 }), min(0.25)), late, 'the new cost may be of the part before');
  assert.deepEqual(lessUsage(more({ costUsd: 0.75 }), c(20, 5)), late, 'also when that part named none');
  assert.deepEqual(lessUsage(more({ costUsd: 0.75 }), whole(0.25)), whole(0.5));
  assert.deepEqual(lessUsage(more({ costUsd: 0.75 }), Z), c(40, 10, { costUsd: 0.75 }));
  assert.equal(lessUsage(sumUsage(c(10, 0, { costUsd: 0.1 }), c(10, 0, { costUsd: 0.2 })), c(20, 0, { costUsd: 0.3 })), null, 'decimal costs leave no rest');
  assert.deepEqual(costOf(sumUsage(sumUsage(c(100, 0, { costUsd: 0.1 }), c(100, 0, { costUsd: 0.2 })), c(100, 0)), { basis: 'metered', rates: RATES }).partial, undefined, 'a bound equal to the table price is not above it');
  assert.deepEqual(sumUsage(whole(0.02), unk), c(20, 5, { costUsdMin: 0.02, reason: WHY }), 'a silent run is not free');
  assert.deepEqual(costOf(sumUsage(whole(0.02), unk), { basis: 'metered' }), { usd: 0.02, basis: 'metered', partial: true, reason: WHY });
  assert.deepEqual(lessUsage(more({ costUsdMin: 0.75 }), whole(0.5)), min(0.25));
  assert.deepEqual(lessUsage(more({ costUsd: 0.75 }), min(0.25)), late, 'the rest may belong to the runs before');
  for (const a of VALUES) for (const b of VALUES) assert.ok((named(lessUsage(sumUsage(a, b), b)) ?? 0) <= (named(a) ?? 0));
});

test('lessUsage: a cost that is named late is kept, or marked when it may be booked already', () => {
  const named = 'a cost was named for tokens that were reported before';
  const unk = unknownUsage(WHY);
  // Nobody priced a run that gave no count, so what is named now for all of them is still to be booked.
  assert.deepEqual(lessUsage(usageOf(c(26, 7, { costUsd: 0.05 })), unk), c(26, 7, { costUsd: 0.05 }));
  assert.deepEqual(lessUsage(usageOf(c(26, 7, { costUsd: 0.05 })), sumUsage(unk, unknownUsage(WHY, { costUsd: 0.02 }))), c(26, 7, { costUsd: 0.03 }));
  assert.deepEqual(lessUsage(unknownUsage(WHY, { costUsd: 0.02 }), unk), c(0, 0, { costUsd: 0.02, reason: WHY }));
  // Nor does a price table reach tokens that came only as a total.
  assert.deepEqual(lessUsage(usageOf({ unsplit: 40, costUsd: 0.05 }), usageOf({ unsplit: 40 })), c(0, 0, { costUsd: 0.05 }));
  assert.deepEqual(lessUsage(usageOf(c(30, 10, { costUsd: 0.05 })), usageOf({ unsplit: 40 })), c(0, 0, { costUsd: 0.05 }));
  // Tokens reported without a cost have the table's price by now: the cost is no second one, and not silence either.
  assert.deepEqual(lessUsage(usageOf(c(20, 5, { costUsd: 0.05 })), c(20, 5)), c(0, 0, { costUsdMin: 0, reason: named }));
  assert.equal(lessUsage(usageOf(c(20, 5, { costUsd: 0.05 })), c(20, 5, { costUsd: 0.05 })), null);
});

/* -------------------------------------------------------------------- cost */

test('costOf: every line of the rule', () => {
  const m = (u, rates = RATES) => costOf(u, { basis: 'metered', rates });
  const s = (u, rates = RATES) => costOf(u, { basis: 'subscription', rates });
  assert.deepEqual(costOf(unknownUsage(WHY), { basis: 'local' }), { usd: 0, basis: 'local' });
  assert.deepEqual(m(c(6, 2)), { usd: 0.007, basis: 'metered' }, 'C1');
  assert.deepEqual(m(c(20, 5)), { usd: 0.0225, basis: 'metered' }, 'C3');
  assert.deepEqual(m(usageOf({ unsplit: 40 })), { usd: null, basis: 'unpriced', reason: ONLY, limitUsd: 0.04 }, 'C4: no price, and the spend limits count it at the dearer rate');
  assert.deepEqual(m(usageOf({ unsplit: 40 }), null), { usd: null, basis: 'unpriced', reason: ONLY });
  assert.deepEqual(m(usageOf({ unsplit: 40, costUsd: 0.02 })), { usd: 0.02, basis: 'metered', reported: true }, 'the provider named the cost');
  assert.deepEqual(m(unknownUsage(WHY, { costUsd: 0.02 })), { usd: 0.02, basis: 'metered', reported: true }, 'C5');
  assert.deepEqual(m(c(40, 10)), { usd: 0.045, basis: 'metered' }, 'C10');
  assert.deepEqual(m(c(8, 0, { reason: BAD })), { usd: 0.008, basis: 'metered', partial: true, reason: BAD }, 'C25: a count is missing, so the price is a lower bound');
  assert.deepEqual(m(c(6, 2, { unsplit: 3 })), { usd: 0.007, basis: 'metered', partial: true, reason: PART, limitUsd: 0.01 });
  assert.deepEqual(m(c(6, 2, { costUsdMin: 0.001, reason: WHY })), { usd: 0.007, basis: 'metered', partial: true, reason: WHY }, 'the table says more, and still not all');
  assert.deepEqual(m(c(6, 2), null), { usd: 0, basis: 'unpriced' });
  assert.deepEqual(m(c(6, 2, { costUsdMin: 0.02 })), { usd: 0.02, basis: 'metered', partial: true }, 'more than the table says');
  assert.deepEqual(m(c(20, 5, { costUsdMin: 0.02 })), { usd: 0.0225, basis: 'metered' }, 'the table says more');
  assert.deepEqual(m(c(20, 5, { costUsdMin: 0.02 }), null), { usd: 0.02, basis: 'metered', partial: true });
  assert.deepEqual(m(c(20, 5, { costUsdMin: 0 }), null), { usd: 0, basis: 'metered', partial: true });
  assert.deepEqual(m(c(0, 0, { unsplit: 40, costUsdMin: 0.02 })), { usd: 0.02, basis: 'metered', partial: true, reason: ONLY, limitUsd: 0.06 }, 'a limit counts the named cost and the total nobody priced');
  assert.deepEqual(m(c(6, 2, { unsplit: 3, costUsdMin: 0.02 })), { usd: 0.02, basis: 'metered', partial: true, reason: PART, limitUsd: 0.023 }, 'the named cost is above the table: the limit starts from it');
  assert.deepEqual(m(c(6, 2, { unsplit: 3, costUsdMin: 0.001 })), { usd: 0.007, basis: 'metered', partial: true, reason: PART, limitUsd: 0.01 }, 'below the table: from the table');
  assert.deepEqual(m(c(0, 0, { unsplit: 40, costUsdMin: 0.02 }), null), { usd: 0.02, basis: 'metered', partial: true, reason: ONLY }, 'no price: the named cost is all a limit can count');
  assert.deepEqual(s(c(6, 2, { costUsdMin: 9 })), { usd: 0, basis: 'subscription', listUsd: 0.007 });
  assert.deepEqual(costOf(c(6, 2, { costUsdMin: 9 }), {}), { usd: 0, basis: 'unpriced' });
  assert.deepEqual(m(null), { usd: null, basis: 'unpriced' });
  assert.deepEqual(m(unknownUsage(WHY)), { usd: null, basis: 'unpriced', reason: WHY });
  assert.deepEqual(s(c(6, 2, { costUsd: 9 })), { usd: 0, basis: 'subscription', listUsd: 0.007 });
  assert.deepEqual(s(c(6, 2), null), { usd: 0, basis: 'subscription' });
  assert.deepEqual(s(usageOf({ unsplit: 40 })), { usd: 0, basis: 'subscription' });
  assert.deepEqual(s(unknownUsage(WHY)), { usd: null, basis: 'unpriced', reason: WHY });
});

test('a negative count never lowers a price', () => {
  assert.equal(L.tokensToUsd({ input: 8, output: -4 }, RATES), 0.008);
  assert.equal(L.tokensToUsd({ input: -8, output: 4 }, RATES), 0.002);
});

test('a 1-hour cache write rate of 0 is a price; without a number it is twice the input rate', () => {
  const u = c(1000, 0, { cacheWrite: 1000, cacheWrite1h: 1000 });
  for (const [rate, want] of [[undefined, 6], [null, 6], ['', 6], ['FAKE', 6], [NaN, 6], [-1, 6], [0, 0], ['0', 0], [7, 7], ['7', 7]]) {
    const rates = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, ...(rate === undefined ? {} : { cacheWrite1h: rate }) };
    assert.deepEqual([L.cacheWrite1hRate(rates), L.tokensToUsd(u, rates)], [want, want / 1000], String(rate));
  }
  for (const k of ['input', 'output', 'cacheRead', 'cacheWrite']) {
    const rates = { input: 1000, output: 1000, cacheRead: 1000, cacheWrite: 1000, [k]: 0 };
    assert.equal(L.tokensToUsd(c(30, 10, { cacheRead: 10, cacheWrite: 10 }), rates), 0.03, `${k}: 0 is a price here too`);
  }
});

test("a finished answer's report that lacks one of its two counts is not whole", () => {
  const missing = { reason: 'only a part of the token counts was reported' };
  for (const [raw, whole, streamed] of [
    [{ input_tokens: 9 }, c(9, 0, missing), c(9, 0)],
    [{ output_tokens: 9 }, c(0, 9, missing), c(0, 9)],
    [{ input_tokens: 9, output_tokens: 0 }, c(9, 0), c(9, 0)],
    [{ total_tokens: 9 }, c(0, 0, { unsplit: 9 }), c(0, 0, { unsplit: 9 })],
  ]) {
    assert.deepEqual(fromProvider(raw, { dialect: 'anthropic', whole: true }), whole);
    assert.deepEqual(fromProvider(raw, { dialect: 'anthropic' }), streamed);
  }
});

test("a frame's report is read beside its error and in it", () => {
  const usage = { prompt_tokens: 20, completion_tokens: 5, cost: 0.02 };
  for (const frame of [{ usage }, { error: { message: 'FAKE', usage } }, { error: 'FAKE', usage }]) {
    assert.deepEqual(L.fromFrame(frame, { dialect: 'openai' }), c(20, 5, INC));
    assert.deepEqual(L.fromFrame(frame, { dialect: 'openai', reportsCost: true }), c(20, 5, { ...INC, costUsd: 0.02 }));
  }
  assert.equal(L.fromFrame({ error: { message: 'FAKE' } }, { dialect: 'openai' }), null);
});

test('the price arithmetic is the one src/usage.js has', () => {
  const rates = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
  const u = c(1000, 50, { cacheRead: 400, cacheWrite: 300, cacheWrite1h: 100 });
  assert.equal(L.tokensToUsd(u, rates), 0.00312);
  assert.equal(savingsOf(u, rates), 0.00063);
  for (const r of [rates, { ...rates, cacheWrite1h: 7 }, {}, null]) {
    assert.equal(L.tokensToUsd(u, r), U.tokensToUsd(u, r));
    assert.equal(L.cacheSavingsUsd(u, r), U.cacheSavingsUsd(u, r));
    if (r) assert.equal(L.cacheWrite1hRate(r), U.cacheWrite1hRate(r));
  }
  for (const n of [0.1 + 0.2, '1.5', null, 'x']) assert.equal(L.roundUsd(n), U.roundUsd(n));
});

/* -------------------------------------------------------------------- rows */

const price = (_leg, u) => costOf(u, { basis: 'metered', rates: RATES });
const A = (usage, status = 502) => ({ target: 'a/m', adapter: 'a', account: 'ACC_A', status, usage });
const metered = (usd) => ({ usd, basis: 'metered' });
const unpriced = (reason) => ({ usd: null, basis: 'unpriced', reason });
/** The cost of a bare total of `n` tokens: no price, and what the spend limits count (RATES.output, the dearer rate). */
const bareTotal = (n) => ({ ...unpriced(ONLY), limitUsd: n / 1000 });
const failedA = (usage, cost, more = {}) => ({ target: 'a/m', status: 502, adapter: 'a', account: 'ACC_A', usage, ...more, cost });
const unk = unknownUsage(WHY);
const mark = { usageReason: WHY };
const ERR = { status: 'error' };

// name, own leg, failed legs, the rest of the entry, stored fields, tokens per source, tokens of the key, estimated
const ROWS = [
  ['C1', c(6, 2), [], {}, { usage: c(6, 2), cost: metered(0.007) }, { b: 8 }, 8, false],
  ['C2', c(6, 2), [A(unk)], {}, { usage: c(6, 2), cost: metered(0.007), own: { usage: c(6, 2), cost: metered(0.007) }, failedLegs: [failedA(Z, unpriced(WHY), mark)] }, { b: 8 }, 8, false],
  ['C3', c(6, 2), [A(c(20, 5))], {}, { usage: c(26, 7), cost: metered(0.0295), own: { usage: c(6, 2), cost: metered(0.007) }, failedLegs: [failedA(c(20, 5), metered(0.0225))] }, { a: 25, b: 8 }, 33, false],
  ['C4', c(6, 2), [A(usageOf({ unsplit: 40 }))], {}, { usage: c(6, 2, { unsplit: 40 }), cost: metered(0.007), own: { usage: c(6, 2), cost: metered(0.007) }, failedLegs: [failedA(c(0, 0, { unsplit: 40 }), bareTotal(40))] }, { a: 40, b: 8 }, 48, false],
  ['C5', c(6, 2), [A(unknownUsage(WHY, { costUsd: 0.02 }))], {}, { usage: c(6, 2), cost: metered(0.027), own: { usage: c(6, 2), cost: metered(0.007) }, failedLegs: [failedA(Z, { ...metered(0.02), reported: true }, mark)] }, { b: 8 }, 8, false],
  ['C6', unk, [A(c(20, 5))], {}, { usage: c(20, 5), ...mark, cost: unpriced(WHY), own: { usage: Z, ...mark, cost: unpriced(WHY) }, failedLegs: [failedA(c(20, 5), metered(0.0225))] }, { a: 25, b: 200 }, 225, true],
  ['C7', unk, [A(c(20, 5))], ERR, { usage: c(20, 5), ...mark, cost: unpriced(WHY), own: { usage: Z, ...mark, cost: unpriced(WHY) }, failedLegs: [failedA(c(20, 5), metered(0.0225))] }, { a: 25 }, 25, false],
  ['C8', unk, [A(null)], ERR, { usage: null, ...mark, cost: unpriced(WHY), own: { usage: Z, ...mark, cost: unpriced(WHY) }, failedLegs: [failedA(Z, unpriced(SILENT), { usageReason: SILENT })] }, {}, 200, true],
  ['C9', c(6, 2), [A(c(20, 5), 429)], ERR, { usage: c(26, 7), cost: metered(0.0295), own: { usage: c(6, 2), cost: metered(0.007) }, failedLegs: [{ ...failedA(c(20, 5), metered(0.0225)), status: 429 }] }, { a: 25, b: 8 }, 33, false],
  ['C11', sumUsage(c(20, 5), unk), [], { retries: 1 }, { usage: c(20, 5), ...mark, cost: { ...metered(0.0225), partial: true, reason: WHY } }, { b: 25 }, 25, false],
  ['C12', c(6, 2), [A(c(20, 5)), A(c(20, 5))], {}, { usage: c(46, 12), cost: metered(0.052), own: { usage: c(6, 2), cost: metered(0.007) }, failedLegs: [failedA(c(20, 5), metered(0.0225)), failedA(c(20, 5), metered(0.0225))] }, { a: 50, b: 8 }, 58, false],
  ['C24', usageOf({ unsplit: 40 }), [], {}, { usage: c(0, 0, { unsplit: 40 }), cost: bareTotal(40) }, { b: 40 }, 40, false],
  ['C28', c(6, 2), [], { cache: 'hit' }, { usage: c(6, 2), cost: metered(0.007) }, {}, 0, false],
  ['C32', undefined, [A(c(20, 5))], ERR, { usage: c(20, 5), cost: metered(0.0225), own: { usage: Z, cost: metered(0) }, failedLegs: [failedA(c(20, 5), metered(0.0225))] }, { a: 25 }, 25, false],
  ['a leg with its own cost, then one without', c(6, 2), [A(c(20, 5, { costUsd: 0.02 }))], {}, { usage: c(26, 7), cost: metered(0.027), own: { usage: c(6, 2), cost: metered(0.007) }, failedLegs: [failedA(c(20, 5), { ...metered(0.02), reported: true })] }, { a: 25, b: 8 }, 33, false],
  ['two runs of one leg, one with its own cost', sumUsage(c(20, 5, { costUsd: 0.02 }), c(6, 2)), [], {}, { usage: c(26, 7), cost: metered(0.0295) }, { b: 33 }, 33, false],
  ['a silent final leg', null, [A(c(20, 5))], {}, { usage: c(20, 5), usageReason: SILENT, cost: unpriced(SILENT), own: { usage: Z, usageReason: SILENT, cost: unpriced(SILENT) }, failedLegs: [failedA(c(20, 5), metered(0.0225))] }, { a: 25, b: 200 }, 225, true],
  ['a failed leg that names no source', c(6, 2), [{ status: 502, usage: c(20, 5) }], {}, { usage: c(26, 7), cost: metered(0.0295), own: { usage: c(6, 2), cost: metered(0.007) }, failedLegs: [{ status: 502, adapter: null, usage: c(20, 5), cost: metered(0.0225) }] }, { b: 8 }, 33, false],
  ['a plain usage with only unsplit', { unsplit: 40 }, [{ unsplit: 3 }], {}, { usage: c(0, 0, { unsplit: 43 }), cost: bareTotal(40), own: { usage: c(0, 0, { unsplit: 40 }), cost: bareTotal(40) }, failedLegs: [{ adapter: null, usage: c(0, 0, { unsplit: 3 }), cost: bareTotal(3) }] }, { b: 40 }, 43, false],
  ['C23, nothing said', null, [], {}, { usage: null, cost: { usd: null, basis: 'unpriced' } }, { b: 200 }, 200, true],
  ['C15 after a failed leg', c(0, 0), [A(c(20, 5))], { ...ERR, answered: true }, { usage: c(20, 5), cost: metered(0.0225), own: { usage: Z, cost: metered(0) }, failedLegs: [failedA(c(20, 5), metered(0.0225))] }, { a: 25, b: 200 }, 225, true],
];

test('a row stores every leg, and the limits read each on its own source', () => {
  for (const [name, own, failed, more, want, bySource, key, estimated] of ROWS) {
    const entry = { adapter: 'b', model: 'b/m', status: 'ok', bytesIn: 400, bytesOut: 400, ...more };
    assert.deepEqual(rowFields({ own, failed, price }), want, name);
    const row = JSON.parse(JSON.stringify(settleRow({ ...entry, _legs: { own, failed } }, { price })));
    assert.deepEqual(row, { ...entry, ...want }, `${name}: settled and read back`);
    assert.deepEqual(Object.fromEntries(limitTokensBySource(row)), bySource, `${name}: per source`);
    assert.deepEqual(limitTokens(row), { tokens: key, estimated }, `${name}: per key`);
    const parts = rowParts(row);
    const failedPart = ({ target: model, status: legStatus, adapter, account = null, toolMode, fallback, ...spent }) => ({ model, adapter, account, status: 'error', legStatus, failedLeg: true, ...spent });
    assert.deepEqual(parts, want.own ? [...want.failedLegs.map(failedPart), { ...entry, ...want.own }] : [row], `${name}: one part per leg`);
    const sum = (rows) => rows.map(rowCounts).reduce((n, x) => n + x.input + x.output + x.unsplit, 0);
    assert.equal(sum(parts), sum([row]), `${name}: the parts hold the row's tokens`);
  }
});

test('a leg with its own cost and one without both reach the spend of their source', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-leg-usage-'));
  try {
    const log = new U.UsageLog(path.join(dir, 'usage.jsonl'));
    log.record(settleRow({ adapter: 'b', model: 'b/m', status: 'ok', _legs: { own: c(6, 2), failed: [A(c(20, 5, { costUsd: 0.02 }))] } }, { price }));
    const reopened = new U.UsageLog(path.join(dir, 'usage.jsonl'));
    for (const l of [log, reopened]) assert.deepEqual([l.spendFor({ adapter: 'a' }), l.spendFor({ adapter: 'b' })], [0.02, 0.007]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a leg retried with only one run naming a cost counts that cost toward the cap, also after reopening', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-leg-usage-'));
  const noTable = (_leg, u) => costOf(u, { basis: 'metered' });
  const bound = (usd) => ({ usd, basis: 'metered', partial: true });
  const run = (costUsd) => c(20, 5, { costUsd });
  const bare = c(6, 2);
  try {
    for (const [i, [own, by, cost]] of [
      [sumUsage(run(0.02), bare), noTable, bound(0.02)],
      [sumUsage(bare, run(0.02)), noTable, bound(0.02)],
      [sumUsage(run(0.02), bare), price, metered(0.0295)],
      [sumUsage(bare, run(0.02)), price, metered(0.0295)],
      [sumUsage(bare, run(0.9)), price, bound(0.9)],
      [sumUsage(run(0), bare), noTable, bound(0)],
    ].entries()) {
      const file = path.join(dir, `usage-${i}.jsonl`);
      const row = settleRow({ adapter: 'b', model: 'b/m', status: 'ok', retries: 1, _legs: { own, failed: [] } }, { price: by });
      assert.deepEqual(row, { adapter: 'b', model: 'b/m', status: 'ok', retries: 1, usage: c(26, 7), cost }, 'the stored usage has no cost field');
      const log = new U.UsageLog(file);
      log.record(row);
      for (const l of [log, new U.UsageLog(file)]) {
        assert.equal(l.spendFor({ adapter: 'b' }), cost.usd);
        if (cost.usd > 0) assert.ok(l.checkSpendCap({ b: cost.usd }, { id: 'b', kind: 'http' }), 'the cap is reached');
        assert.equal(l.checkSpendCap({ b: cost.usd + 0.001 }, { id: 'b', kind: 'http' }), null);
      }
    }
    const failed = rowFields({ own: bare, failed: [A(sumUsage(run(0.02), bare))], price: (leg, u) => (leg.adapter === 'a' ? noTable : price)(leg, u) });
    assert.deepEqual([failed.cost, failed.own.cost, failed.failedLegs[0].cost], [bound(0.027), metered(0.007), bound(0.02)]);
    const plan = rowFields({ own: bare, failed: [A(sumUsage(run(0), bare))], price: (leg, u) => costOf(u, { basis: leg.adapter === 'a' ? 'metered' : 'subscription' }) });
    assert.deepEqual([plan.cost, plan.own.cost], [bound(0), { usd: 0, basis: 'subscription' }], 'a bound of 0 beside a plan keeps its mark');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rowParts gives one part per leg of a new row, and only the last carries the request', () => {
  const entry = { ts: 'T', key: 'fp:FAKE', tag: 't', adapter: 'b', account: 'ACC_B', model: 'alias', status: 'ok', ms: 9, bytesIn: 400, cachePlan: {}, _legs: { own: c(6, 2), failed: [A(c(20, 5)), A(unk)] } };
  const row = settleRow(entry, { price });
  const parts = rowParts(row);
  const shared = { ts: 'T', key: 'fp:FAKE', tag: 't' };
  const leg = { ...shared, model: 'a/m', adapter: 'a', account: 'ACC_A', status: 'error', legStatus: 502, failedLeg: true };
  assert.deepEqual(parts, [
    { ...leg, usage: c(20, 5), cost: metered(0.0225) },
    { ...leg, usage: Z, usageReason: WHY, cost: unpriced(WHY) },
    { ...shared, adapter: 'b', account: 'ACC_B', model: 'alias', status: 'ok', ms: 9, bytesIn: 400, cachePlan: {}, usage: c(6, 2), cost: metered(0.007) },
  ]);
  const counts = (n, more) => ({ ...n, unsplit: 0, known: true, partial: false, reason: null, ...more });
  assert.deepEqual(parts.map(rowCounts), [counts(c(20, 5)), counts(Z, { known: false, reason: WHY }), counts(c(6, 2))]);
  assert.ok(Object.isFrozen(rowCounts(row)));
  assert.deepEqual(rowCounts({ usage: c(8, 0), usageReason: BAD }), counts(c(8, 0), { known: false, partial: true, reason: BAD }));
  const old = { usage: c(20, 5), usageReason: WHY, failedLegs: [{ target: 'a/m', usage: c(20, 5) }] };
  assert.deepEqual(rowParts(old), [old], 'a row without `own` is one part');
  assert.deepEqual(rowCounts(old), counts(Z, { known: false, reason: WHY }), 'and reads as unknown, as before');
  assert.deepEqual(rowCounts({ status: 'limited' }), counts(Z));
  for (const x of [null, undefined, 'x']) assert.deepEqual(rowCounts(x), counts(Z, { known: false, reason: 'the usage report could not be read' }), 'no row is no known zero');
});

test('settleRow leaves other entries alone and tells the caller whose price it asks for', () => {
  const plain = { adapter: 'b', usage: c(1, 1) };
  assert.equal(settleRow(plain, { price }), plain);
  const asked = [];
  settleRow({ adapter: 'b', model: 'x', _legs: { own: { usage: c(1, 1), upstreamModel: 'up' }, failed: [A(c(2, 2))] } }, { price: (leg) => { asked.push([leg.adapter, leg.target ?? leg.upstreamModel]); throw new Error('FAKE'); } });
  assert.deepEqual(asked.sort(), [['a', 'a/m'], ['b', 'up']]);
  assert.deepEqual(settleRow({ adapter: 'b', status: 'error', _legs: {} }, { price }), { adapter: 'b', status: 'error', cost: metered(0) }, 'C30: no leg ran, so no usage');
});

test('a leg record that cannot be read is an unknown row, never a free one', () => {
  const trap = new Proxy({}, { get() { throw new Error('FAKE'); }, has() { throw new Error('FAKE'); } });
  const unread = { usage: null, usageReason: 'the usage report could not be read', cost: unpriced('the leg could not be priced') };
  const entry = { adapter: 'b', status: 'ok', bytesIn: 400, bytesOut: 400 };
  const getter = Object.defineProperty({ ...entry }, '_legs', { enumerable: true, get() { throw new Error('FAKE'); } });
  for (const e of [{ ...entry, _legs: trap }, { ...entry, _legs: { own: trap } }, { ...entry, _legs: { own: c(6, 2), failed: [trap] } }, { ...entry, _legs: { own: c(6, 2), failed: {} } }, { ...entry, _legs: 'bad' }, { ...entry, _legs: null }, getter]) {
    const row = settleRow(e, { price });
    assert.deepEqual(row, { ...entry, ...unread });
    assert.deepEqual(limitTokens(row), { tokens: 200, estimated: true });
  }
  for (const x of [trap, null, undefined, 'bad']) assert.deepEqual(rowFields(x), unread);
  for (const cost of [{ usd: NaN, basis: 'metered' }, { usd: -1, basis: 'metered' }, {}, 'bad', null, trap]) {
    assert.deepEqual(rowFields({ own: c(6, 2), failed: [A(c(20, 5))], price: () => cost }).cost, unread.cost, 'a price that is no number is not 0');
  }
});

/* ---------------------------------------------------------------- old rows */

const LEG = { target: 'a/m', status: 502, usage: c(20, 5) };
const b = { adapter: 'b', status: 'ok', bytesIn: 400, bytesOut: 400 };
const OLD = [
  ['plain', { ...b, usage: c(6, 2) }, 8, false, { b: 8 }],
  ['a known zero', { ...b, usage: Z }, 0, false, {}],
  ['usage null', { ...b, usage: null, usageReason: WHY }, 200, true, { b: 200 }],
  ['usage absent, refused', { ...b, ...ERR }, 200, true, {}],
  ['a total', { ...b, usage: { ...Z, total: 40 } }, 0, false, {}],
  ['a failed leg without cost', { ...b, usage: c(26, 7), failedLegs: [LEG] }, 33, false, { a: 25, b: 8 }],
  ['a failed leg with adapter and cost', { ...b, usage: c(26, 7), failedLegs: [{ ...LEG, adapter: 'a2', cost: metered(0.02) }] }, 33, false, { a2: 25, b: 8 }],
  ['a failed leg larger than the row', { ...b, usage: c(6, 2), failedLegs: [LEG] }, 8, false, { a: 8 }],
  ['a reason beside counts', { ...b, usage: c(20, 5), usageReason: WHY, failedLegs: [LEG] }, 25, false, { a: 25 }],
  ['a reason inside the usage', { ...b, usage: { ...c(20, 5), reason: WHY } }, 200, true, { b: 200 }],
  ['one count null', { ...b, usage: { input: 3, output: null } }, 200, true, { b: 200 }],
  ['a negative count', { ...b, usage: c(3, -1) }, 200, true, { b: 200 }],
  ['a cut answer with 0/0', { ...b, ...ERR, answered: true, usage: Z }, 200, true, { b: 200 }],
  ['an error with counts', { ...b, ...ERR, usage: c(6, 2) }, 8, false, { b: 8 }],
  ['a cache hit', { ...b, cache: 'hit', usage: c(6, 2) }, 0, false, {}],
  ['a semantic hit', { ...b, cache: 'hit-semantic' }, 0, false, {}],
  ['limited', { ...b, status: 'limited' }, 200, true, {}],
  ['external', { face: 'external', adapter: 'b', status: 'ok', requests: 3, usage: { input: 9, output: 1 } }, 10, false, { b: 10 }],
  ['batch', { ...b, face: 'batch', usage: c(100, 10, { cacheRead: 40, cacheWrite1h: 5 }), cost: metered(0.01) }, 110, false, { b: 110 }],
  ['no bytes', { adapter: 'b', status: 'ok' }, 1, true, { b: 1 }],
  ['no adapter', { status: 'ok', usage: c(6, 2) }, 8, false, {}],
  ['no row', null, 0, false, {}],
];

test('C31: an old row counts as src/quota.js counts it, and as these numbers say', () => {
  for (const [name, row, tokens, estimated, bySource] of OLD) {
    assert.deepEqual(limitTokens(row), { tokens, estimated }, name);
    assert.deepEqual(limitTokens(row), rowTokens(row), `${name}: rowTokens`);
    assert.deepEqual(Object.fromEntries(limitTokensBySource(row)), bySource, `${name}: per source`);
    assert.deepEqual([...limitTokensBySource(row)], [...sourceTokens(row)], `${name}: sourceTokens`);
  }
});

/* ------------------------------------------------------------------ reasons */

test('a reason read again is not searched for keys again, until a key comes or goes', (t) => {
  const key = 'FAKE-EXAMPLE-0123456789abcdef';
  const row = { adapter: 'a', model: 'm', status: 'ok', usage: null, usageReason: `the source said ${key}` };
  assert.equal(rowCounts(row).reason, row.usageReason);
  registerSecrets([key]);
  t.after(() => forgetSecrets([key]));
  assert.ok(!rowCounts(row).reason.includes(key), 'a key registered after the first reading is taken out');

  const replace = t.mock.method(String.prototype, 'replace');
  for (let i = 0; i < 1000; i++) rowCounts(row);
  const searched = replace.mock.calls.length;
  assert.ok(searched < 10, `1000 readings of one reason: ${searched} searches`);
});

test('many different reasons do not pile up, and a long one reads as before', () => {
  for (let i = 0; i < 1200; i++) assert.equal(unknownUsage(`FAKE reason ${i}`).reason, `FAKE reason ${i}`);
  assert.equal(unknownUsage(` ${'x'.repeat(5000)} `).reason, `${'x'.repeat(199)}…`);
  assert.equal(unknownUsage('   ').reason, SILENT);
  assert.equal(unknownUsage(7).reason, SILENT);
});

/* ------------------------------------------------------------- whole module */

test('the module exports the contract and nothing else, and none of it throws', () => {
  const names = ['cacheSavingsUsd', 'cacheWrite1hRate', 'costOf', 'fromFrame', 'fromProvider', 'kindOf', 'lessUsage', 'limitTokens', 'limitTokensBySource', 'limitUsd', 'mergeReports', 'promptTokensOf', 'responseUsage', 'roundUsd', 'rowCounts', 'rowFields', 'rowParts', 'savingsOf', 'settleRow', 'sumUsage', 'tokensOf', 'tokensToUsd', 'unknownUsage', 'usageOf', 'usageOfEvent', 'zeroUsage'];
  assert.deepEqual(Object.keys(L).sort(), names);
  const trap = new Proxy({}, { get() { throw new Error('FAKE'); }, has() { throw new Error('FAKE'); }, ownKeys() { throw new Error('FAKE'); } });
  const odd = [undefined, null, 0, -1, NaN, '', 'x', true, Symbol('FAKE'), 10n, [], {}, () => {}, trap, { usage: trap }, { own: trap, failed: [trap], price: trap }, { own: {}, failedLegs: trap }, { _legs: trap }, { input: Symbol('FAKE') }, { type: 'usage', usage: trap }];
  for (const name of names) for (const x of odd) for (const y of odd) assert.doesNotThrow(() => L[name](x, y), name);
  for (const dialect of Object.keys(INTAKE)) assert.equal(kindOf(fromProvider(trap, { dialect })), 'unknown');
  const huge = usageOf({ input: 1e308, output: 1e308 });
  assert.ok(Number.isFinite(tokensOf(sumUsage(huge, huge))), 'a count stays a number JSON can hold');
});
