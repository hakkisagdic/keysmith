/**
 * The usage contract (src/leg-usage.js): what each provider report becomes, and that adding never loses or
 * invents a token. C1 to C32 are the case numbers of the contract's design (FAB-5758). Every report here is
 * made by hand.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../src/leg-usage.js';

const { fromProvider, unknownUsage, zeroUsage, usageOf, usageOfEvent, mergeReports, sumUsage, lessUsage, kindOf, tokensOf } = L;

const c = (input, output, more = {}) => ({ input, output, cacheRead: 0, cacheWrite: 0, ...more });
const Z = c(0, 0);
const WHY = 'FAKE reason';
const BAD = 'a token count was malformed';
const SILENT = 'no token counts were reported';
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
  assert.deepEqual(usageOf({ input: 0, output: 0, total: 40 }), c(0, 0, { unsplit: 40 }));
  assert.deepEqual(usageOf({ input: 0, output: 0, unsplit: -5 }), c(0, 0, { reason: BAD }), 'a malformed count is not a zero');
  assert.deepEqual(usageOf({ unsplit: -5, total: 40 }), c(0, 0, { unsplit: 40, reason: BAD }), 'nor does it hide a total');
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
const VALUES = [null, unknownUsage(WHY), unknownUsage('another FAKE reason', { costUsd: 0.5 })];
for (const input of NUMS) for (const output of NUMS) for (const unsplit of NUMS) for (const reason of ['', WHY]) {
  VALUES.push(usageOf({ input, output, unsplit, cacheRead: Math.min(input, 5), reason, ...(unsplit === 7 ? { costUsd: 0.25 } : {}) }));
}

test('sumUsage keeps every token and mark in any order and grouping, and a cost only when it is whole', () => {
  const unpriced = (u) => tokensOf(u) > 0 && u.costUsd === undefined;
  for (const [i, a] of VALUES.entries()) for (const [j, b] of VALUES.entries()) {
    const s = sumUsage(a, b);
    assert.equal(tokensOf(s), tokensOf(a) + tokensOf(b));
    if (unpriced(a) || unpriced(b)) assert.equal(s.costUsd, undefined, 'a part without a cost is not free');
    else assert.equal(s?.costUsd ?? 0, (a?.costUsd ?? 0) + (b?.costUsd ?? 0));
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

/* ------------------------------------------------------------- whole module */

test('the module exports the contract and nothing else, and none of it throws', () => {
  const names = ['fromProvider', 'kindOf', 'lessUsage', 'mergeReports', 'sumUsage', 'tokensOf', 'unknownUsage', 'usageOf', 'usageOfEvent', 'zeroUsage'];
  assert.deepEqual(Object.keys(L).sort(), names);
  const trap = new Proxy({}, { get() { throw new Error('FAKE'); }, has() { throw new Error('FAKE'); }, ownKeys() { throw new Error('FAKE'); } });
  const odd = [undefined, null, 0, -1, NaN, '', 'x', true, Symbol('FAKE'), 10n, [], {}, () => {}, trap, { usage: trap }, { own: trap, failed: [trap], price: trap }, { own: {}, failedLegs: trap }, { _legs: trap }, { input: Symbol('FAKE') }, { type: 'usage', usage: trap }];
  for (const name of names) for (const x of odd) for (const y of odd) assert.doesNotThrow(() => L[name](x, y), name);
  for (const dialect of Object.keys(INTAKE)) assert.equal(kindOf(fromProvider(trap, { dialect })), 'unknown');
  const huge = usageOf({ input: 1e308, output: 1e308 });
  assert.ok(Number.isFinite(tokensOf(sumUsage(huge, huge))), 'a count stays a number JSON can hold');
});
