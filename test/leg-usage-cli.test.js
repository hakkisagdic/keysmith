/**
 * What the CLI side makes of token counts (FAB-5758, slice 5): the parsers, the CLI adapter's retry, the
 * emulated tools, the tool router and the bridge all speak src/leg-usage.js. No token of a report is lost or
 * counted twice, and a run that said nothing is marked. Every stream here is made by hand; C10, C11, C18 and
 * C22 are the case numbers of the contract's design.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PARSERS, usageEvent } from '../src/parsers.js';
import { CliAdapter } from '../src/cli-adapter.js';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';
import { emulate } from '../src/tools/emulate.js';
import { toolEvents } from '../src/tools/router.js';
import { mergeReports, sumUsage, tokensOf, unknownUsage, usageOfEvent } from '../src/leg-usage.js';
import { LlmError } from '../src/util.js';

const c = (input, output, more = {}) => ({ input, output, cacheRead: 0, cacheWrite: 0, ...more });
const BAD = 'a token count was malformed';
const cleanups = [];
after(async () => {
  for (const fn of cleanups.reverse()) await fn();
});

async function collect(events) {
  const out = [];
  for await (const e of events) out.push(e);
  return out;
}
async function* list(items) {
  yield* items;
}
const parse = (name, lines, opts) => collect(PARSERS[name](list(lines.map((l) => JSON.stringify(l))), opts));
/** The one value a run's events carry, as a face reads them; null when they carry none. */
const said = (events) => events.map(usageOfEvent).reduce(mergeReports, null);

/* ----------------------------------------------------------------- parsers */

/** One usage report `u` in each CLI's own stream, and the names that CLI gives its counts. */
const SNAKE = ['input_tokens', 'output_tokens', 'total_tokens'];
const FORMATS = {
  'cmd-ndjson': [(u) => [{ type: 'result', subtype: 'success', usage: u }], ['inputTokens', 'outputTokens', 'total']],
  'opencode-ndjson': [(u) => [{ type: 'step_finish', part: { tokens: u } }], ['input', 'output', 'total']],
  'claude-stream-json': [(u) => [{ type: 'result', result: 'ok', usage: u }], SNAKE],
  'agy-stream-json': [(u) => [{ event: 'step_update', step_update: { step_type: 'agent_response', usage: u } }, { event: 'result', result: { status: 'SUCCESS', response: 'ok' } }], SNAKE],
  'kiro-stream-json': [(u) => [{ type: 'metadata', data: { tokenUsage: u } }, { type: 'runFinished', data: { finalText: 'ok' } }], ['inputTokens', 'outputTokens', 'total']],
  'codex-json': [(u) => [{ type: 'turn.completed', usage: u }], SNAKE],
  'harness-json': [(u) => [{ type: 'result', usage: u }], SNAKE],
};

for (const [name, [lines, [input, output, total]]] of Object.entries(FORMATS)) {
  test(`${name}: full counts, only a total, negative, text, zeros, nothing`, async () => {
    const report = async (u) => said(await parse(name, lines(u)));
    assert.deepEqual(await report({ [input]: 20, [output]: 5 }), c(20, 5));
    assert.deepEqual(await report({ [total]: 40 }), c(0, 0, { unsplit: 40 }));
    assert.deepEqual(await report({ [input]: 8, [output]: -1 }), c(8, 0, { reason: BAD }), 'C25');
    assert.deepEqual(await report({ [input]: 'many', [output]: 5 }), c(0, 5, { reason: BAD }));
    assert.deepEqual(await report({ [input]: 'many', [output]: -1, [total]: 40 }), c(0, 0, { unsplit: 40, reason: BAD }), 'C26');
    assert.deepEqual(await report({ [input]: -3, [output]: -1 }), c(0, 0, { reason: BAD }), 'unknown, with the reason');
    assert.equal(await report({ [input]: 0, [output]: 0 }), null, 'C22: an agent run cannot cost 0 tokens');
    assert.equal(await report({}), null);
    assert.equal(await report(undefined), null);
  });
}

test('every usage event carries a value of the contract, an unknown one is a usage_unknown event', async () => {
  for (const [name, [lines, [input, output]]] of Object.entries(FORMATS)) {
    const good = (await parse(name, lines({ [input]: 20, [output]: 5 }))).find((e) => e.type === 'usage');
    assert.ok(Object.isFrozen(good.usage), name);
    const bad = await parse(name, lines({ [input]: -1, [output]: -1 }));
    assert.deepEqual(bad.filter((e) => e.type.startsWith('usage')), [{ type: 'usage_unknown', reason: BAD, ...(good.scope ? { scope: good.scope } : {}) }], name);
  }
});

test('a report that cannot be read does not hide the readable one beside it or before it', async () => {
  const beside = await parse('harness-json', [{ type: 'result', usage: { input_tokens: -1 }, tokens: { input: 20, output: 5 } }]);
  assert.deepEqual(said(beside), c(20, 5));
  const before = await parse('harness-json', [{ type: 'a', usage: { input_tokens: 20, output_tokens: 5 } }, { type: 'b', usage: { input_tokens: 'x', output_tokens: 'y' } }]);
  assert.equal(tokensOf(said(before)), 25);
  const kiro = await parse('kiro-stream-json', [{ type: 'metadata', data: { tokenUsage: { inputTokens: 'x' }, usage: { inputTokens: 20, outputTokens: 5 } } }]);
  assert.deepEqual(said(kiro), c(20, 5));
  // A line's own text under a count's name is no report, so it is no malformed one either.
  assert.equal(said(await parse('kiro-stream-json', [{ type: 'metadata', data: { input: 'FAKE text', output: 'FAKE text' } }])), null);
});

test('agy: steps add up, a bad step marks the sum, and the result line is read when no step could be', async () => {
  const step = (usage) => ({ event: 'step_update', step_update: { step_type: 'agent_response', usage } });
  const end = (usage) => ({ event: 'result', result: { status: 'SUCCESS', response: 'ok', usage } });
  const steps = [step({ input_tokens: 20, output_tokens: 5 }), step({ total_tokens: 30 }), step({ input_tokens: 4, output_tokens: -1 })];
  const want = c(24, 5, { unsplit: 30, reason: BAD });
  assert.deepEqual(said(await parse('agy-stream-json', [...steps, end({ input_tokens: 900, output_tokens: 90 })])), want);
  assert.deepEqual(said(await parse('agy-stream-json', steps)), want, 'a stopped run has no result line');
  const perStep = await parse('agy-stream-json', [...steps, end({ input_tokens: 900, output_tokens: 90 })], { perStepUsage: true });
  assert.deepEqual(perStep.map(usageOfEvent).reduce(sumUsage, null), want);
  assert.deepEqual(said(await parse('agy-stream-json', [step({ input_tokens: 'x' }), end({ input_tokens: 9, output_tokens: 1 })])), c(9, 1));
});

test('claude per message: growth adds up to the last report, also past a report that cannot be read', async () => {
  const msg = (usage) => ({ type: 'assistant', message: { id: 'm1', content: [], usage } });
  const events = await parse('claude-stream-json', [msg({ input_tokens: 100, output_tokens: 5 }), msg({ input_tokens: 100, output_tokens: -1 }), msg({ input_tokens: 100, output_tokens: 8 })], { perMessageUsage: true });
  assert.equal(tokensOf(events.map(usageOfEvent).reduce(sumUsage, null)), 108);
});

test('several reports of one run keep the largest per field: no split is lost to a later total, nor a count to a smaller report', async () => {
  const split = { type: 'message', message: { usage: { input_tokens: 400, output_tokens: 112 } } };
  const total = { type: 'complete', total_tokens: 512 };
  for (const lines of [[split, total], [total, split]]) assert.deepEqual(said(await parse('harness-json', lines)), c(400, 112));
  const cline = (u) => ({ type: 'say', say: 'api_req_started', text: JSON.stringify(u) });
  assert.deepEqual(said(await parse('harness-json', [cline({ tokensIn: 100, tokensOut: 20, cacheReads: 40 }), cline({ tokensIn: 30, tokensOut: 5 })])), c(100, 20, { cacheRead: 40 }));
  const kiro = (tokenUsage) => ({ type: 'metadata', data: { tokenUsage } });
  assert.deepEqual(said(await parse('kiro-stream-json', [kiro({ inputTokens: 100, outputTokens: 20 }), kiro({ inputTokens: 30, outputTokens: 5 })])), c(100, 20));
});

test('C18: Gemini stats of two models, one with only a total, in both orders', async () => {
  const one = { tokens: { prompt: 100, cached: 40, candidates: 10, thoughts: 5 } };
  const two = { tokens: { total: 30 } };
  for (const models of [{ a: one, b: two }, { b: two, a: one }]) {
    assert.deepEqual(said(await parse('harness-json', [{ response: 'ok', stats: { models } }])), c(100, 15, { cacheRead: 40, reasoning: 5, unsplit: 30 }));
  }
  const bad = { tokens: { prompt: 8, candidates: -1 } };
  assert.deepEqual(said(await parse('harness-json', [{ response: 'ok', stats: { models: { one, bad } } }])), c(108, 15, { cacheRead: 40, reasoning: 5, reason: BAD }));
});

test('Goose: its total is unsplit, not output, and all of it counts', async () => {
  const u = said(await parse('harness-json', [{ type: 'complete', total_tokens: 512 }]));
  assert.deepEqual(u, c(0, 0, { unsplit: 512 }));
  assert.equal(tokensOf(u), 512);
  assert.deepEqual(said(await parse('harness-json', [{ type: 'complete', total_tokens: 512, output: 'FAKE text' }])), u);
});

test('opencode: its reasoning count is in no count', async () => {
  assert.equal(tokensOf(said(await parse('opencode-ndjson', [{ type: 'step_finish', part: { tokens: { input: 10, output: 5, reasoning: 3, cache: { read: 2, write: 1 } } } }]))), 18);
});

/* ----------------------------------------------------------- emulated tools */

const SPEC = { tools: [{ name: 'get_weather', description: 'FAKE', parameters: { type: 'object', properties: {} } }], choice: { mode: 'auto' }, parallel: true, unsupported: [] };
const ASK = [{ role: 'user', text: 'Weather?' }];
const OK = JSON.stringify({ final: 'sunny' });
const usage = (input, output, more) => ({ type: 'usage', usage: c(input, output, more) });
const text = (t) => ({ type: 'delta', text: t });
const GAP = 'FAKE CLI reported no token counts';

/** An adapter whose runs are `runs`, in order: each a list of events, the error last when the run throws. */
function fake(runs, extra = {}) {
  let n = 0;
  return {
    id: 'fake',
    maxPromptChars: 1e6,
    timeoutMs: 600_000,
    toolMode: 'auto',
    ready() {},
    acquire: async () => () => {},
    usageGap: () => GAP,
    async emulateRun() {
      const run = runs[n++];
      return {
        events: (async function* () {
          for (const e of run) {
            if (e instanceof Error) throw e;
            yield e;
          }
        })(),
        stop() {},
        done: Promise.resolve({ code: 0 }),
      };
    },
    ...extra,
  };
}
async function drive(events) {
  const seen = [];
  try {
    for await (const e of events) seen.push(e);
  } catch (error) {
    return { seen, error };
  }
  return { seen, error: null };
}
const emulated = (runs, opts = {}) => drive(emulate(fake(runs), { spec: SPEC, messages: ASK, ...opts }));

test('emulate: two runs add up (C10), reports of one run do not, a silent run marks the sum (C11) in either place', async () => {
  let r = await emulated([[text('prose'), usage(20, 5)], [text(OK), usage(20, 5)]]);
  assert.deepEqual(said(r.seen), c(40, 10));
  r = await emulated([[text(OK), usage(20, 1), usage(20, 5)]]);
  assert.deepEqual(said(r.seen), c(20, 5));
  for (const runs of [[[text('prose'), usage(20, 5)], [text(OK)]], [[text('prose')], [text(OK), usage(20, 5)]]]) {
    r = await emulated(runs);
    assert.deepEqual(said(r.seen), c(20, 5, { reason: GAP }));
  }
  r = await emulated([[text('prose')], [text(OK)]]);
  assert.deepEqual(r.seen.filter((e) => e.type.startsWith('usage')), [{ type: 'usage_unknown', reason: GAP }]);
  r = await emulated([[text('prose'), usage(0, 0, { unsplit: 40 })], [text(OK), usage(20, 5)]]);
  assert.deepEqual(said(r.seen), c(20, 5, { unsplit: 40 }));
});

test('emulate: a second run that fails with a usage of its own: each run once', async () => {
  const boom = () => Object.assign(new Error('FAKE failure'), { usage: c(7, 3) });
  let r = await emulated([[text('prose'), usage(20, 5)], [boom()]]);
  assert.deepEqual(r.error.usage, c(27, 8));
  r = await emulated([[text('prose'), usage(20, 5)], [usage(7, 3), boom()]]);
  assert.deepEqual(r.error.usage, c(27, 8), 'the event and the error are two reports of one run');
  r = await emulated([[text('prose'), usage(20, 5)], [new Error('FAKE failure')]]);
  assert.deepEqual(r.error.usage, c(20, 5, { reason: GAP }));
  r = await emulated([[boom()]], { carried: c(1, 1) });
  assert.deepEqual(r.error.usage, c(8, 4));
  r = await emulated([[new Error('FAKE failure')]]);
  assert.equal(r.error.usage, undefined, 'nothing was said: the leg carries no usage');
});

test("emulate: a second run that the source's own limits refuse is no retry, and the first one still counts; one that the source refuses is", async () => {
  const second = async (first, mark) => {
    const refusal = Object.assign(new LlmError('FAKE refusal', { status: 429 }), mark);
    let n = 0;
    const emulateRun = async () => (n++
      ? { events: list([]), stop() {}, done: Promise.resolve({ code: 1, abortError: refusal }) }
      : { events: list(first), stop() {}, done: Promise.resolve({ code: 0 }) });
    const { seen, error } = await drive(emulate(fake([], { emulateRun }), { spec: SPEC, messages: ASK }));
    assert.equal(error, refusal);
    return [seen.filter((e) => e.type === 'retry').length, error.retries, error.usage];
  };
  const limit = { localLimit: { adapterId: 'fake' } };
  assert.deepEqual(await second([text('prose'), usage(20, 5)], limit), [0, undefined, c(20, 5)]);
  assert.deepEqual(await second([text('prose')], limit), [0, undefined, c(0, 0, { reason: GAP })], 'asked once, and what it spent is unknown');
  assert.deepEqual(await second([text('prose'), usage(20, 5)], {}), [1, 1, c(20, 5, { reason: GAP })]);
});

/* ------------------------------------------------------------------ router */

test('router: a bridge turn that fails over to emulation: counts in both, in one, only a total in the first', async () => {
  const turn = async (events, errorUsage, run) => {
    const mcp = {
      check: () => ({ ok: true }),
      async *run() {
        yield* events;
        throw Object.assign(new Error('FAKE failure'), { fallbackReason: 'timeout', ...(errorUsage ? { usage: errorUsage } : {}) });
      },
    };
    const r = await drive(toolEvents({ adapter: fake([run]), model: 'm' }, { spec: SPEC, messages: ASK, plain: [], mcp }));
    assert.equal(r.error, null);
    return said(r.seen);
  };
  const both = [text(OK), usage(20, 5)];
  assert.deepEqual(await turn([usage(7, 3)], null, both), c(27, 8));
  assert.deepEqual(await turn([usage(7, 3)], c(9, 2), both), c(29, 8), 'two reports of one turn');
  assert.deepEqual(await turn([usage(7, 1), usage(9, 2)], null, both), c(29, 7), 'a second report of one turn is not a second turn');
  assert.deepEqual(await turn([usage(0, 0, { unsplit: 40 })], null, both), c(20, 5, { unsplit: 40 }));
  assert.deepEqual(await turn([usage(7, 3)], null, [text(OK)]), c(7, 3, { reason: GAP }));
  assert.deepEqual(await turn([{ type: 'usage_unknown', reason: 'FAKE reason' }], null, both), c(20, 5, { reason: 'FAKE reason' }));
});

test('router: an engine that ran, failed and said nothing marks what the next engine counts; one that never ran does not', async () => {
  const turn = async (events, error) => {
    const mcp = { check: () => ({ ok: true }), async *run() { yield* events; throw Object.assign(new Error('FAKE failure'), error); } };
    return said((await drive(toolEvents({ adapter: fake([[text(OK), usage(20, 5)]]), model: 'm' }, { spec: SPEC, messages: ASK, plain: [], mcp }))).seen);
  };
  const ran = { type: 'bridge', session: 'FAKE', path: 'new', turn: 1 };
  assert.deepEqual(await turn([ran], { fallbackReason: 'timeout' }), c(20, 5, { reason: 'fake reported no token counts before it failed (mcp)' }));
  assert.deepEqual(await turn([], { fallbackReason: 'spawn_failed' }), c(20, 5));
  // The engine after it waits for a process and its client leaves: the leg was asked all the same.
  const mcp = { check: () => ({ ok: true }), async *run() { yield ran; throw Object.assign(new Error('FAKE failure'), { fallbackReason: 'timeout' }); } };
  const left = async () => { throw Object.assign(new Error('FAKE left'), { notAsked: true }); };
  const r = await drive(toolEvents({ adapter: fake([], { acquire: left }), model: 'm' }, { spec: SPEC, messages: ASK, plain: [], mcp }));
  assert.deepEqual(r.error.usage, c(0, 0, { reason: 'fake reported no token counts before it failed (mcp)' }));
});

test('a value without a count keeps its cost, whole or a lower bound, as an event', () => {
  for (const u of [unknownUsage('FAKE reason', { costUsd: 0.02 }), sumUsage(unknownUsage('FAKE reason', { costUsd: 0.02 }), unknownUsage('FAKE reason'))]) {
    assert.deepEqual(usageOfEvent(usageEvent(u)), u);
  }
});

test('a run total without a count says that it is the whole run, so a bridge does not add its cost to what earlier answers booked', () => {
  const total = usageEvent(unknownUsage('FAKE reason', { costUsd: 0.05 }), { scope: 'run' });
  assert.deepEqual(total, { type: 'usage_unknown', reason: 'FAKE reason', costUsd: 0.05, scope: 'run' });
  assert.equal(Object.hasOwn(usageEvent(unknownUsage('FAKE reason')), 'scope'), false, 'none is made up');
});

/* ------------------------------------------- the CLI adapter, and a gateway */

const KEY = 'ks_FAKE_leg_usage_cli';

/** A CLI that prints `first` on its first run and `second` when it is asked again, which then ends with the code `exit`. */
function cli(first, second = first, extra = {}, exit = 0) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keysmith-legcli-'));
  cleanups.push(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const bin = path.join(dir, 'fake-cli');
  const print = (lines) => JSON.stringify(lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  fs.writeFileSync(bin, `#!/usr/bin/env node\nconst again = process.argv.at(-1).startsWith('RETRY:');\nprocess.exitCode = again ? ${exit} : 0;\nprocess.stdout.write(again ? ${print(second)} : ${print(first)});\n`, { mode: 0o755 });
  return new CliAdapter('fake', { bin, args: ['{prompt}'], parser: 'agy-stream-json', toolDenialRetry: 'RETRY: text only.', timeoutMs: 120_000, ...extra });
}
const agyStep = (usage) => ({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'DONE', usage } });
const refused = (usage) => [agyStep(usage), { event: 'result', result: { status: 'SUCCESS', response: '', denied_actions: [{ action: 'command' }] } }];
const answered = (usage) => [agyStep(usage), { event: 'result', result: { status: 'SUCCESS', response: 'the answer' } }];
const RUN = { input_tokens: 20, output_tokens: 5 };

test('CLI adapter: a refused run and its retry: both counted (C10), one silent in either place (C11), only a total', async () => {
  const spent = async (a, b) => said(await collect(cli(refused(a), answered(b)).complete({ model: '', messages: [{ role: 'user', content: 'go' }] })));
  const gap = 'fake reported no token counts for this run (parser agy-stream-json)';
  assert.deepEqual(await spent(RUN, RUN), c(40, 10));
  assert.deepEqual(await spent(RUN, undefined), c(20, 5, { reason: gap }));
  assert.deepEqual(await spent(undefined, RUN), c(20, 5, { reason: gap }));
  assert.deepEqual(await spent({ total_tokens: 40 }, RUN), c(20, 5, { unsplit: 40 }));
});

test('CLI adapter: a retry that never starts keeps what the refused run spent', async () => {
  const adapter = cli(refused(RUN), answered(RUN));
  const spawn = adapter._spawnStream.bind(adapter);
  let n = 0;
  adapter._spawnStream = async (opts) => {
    if (n++) throw Object.assign(new Error('FAKE left'), { notAsked: true });
    return spawn(opts);
  };
  const { error } = await drive(adapter.complete({ model: '', messages: [{ role: 'user', content: 'go' }] }));
  assert.deepEqual(error.usage, c(20, 5));
});

test('CLI adapter: a retry that fails: what both runs spent is on the failure, and a silent one is marked', async () => {
  const failed = async (second) => (await drive(cli(refused(RUN), second, {}, 1).complete({ model: '', messages: [{ role: 'user', content: 'go' }] }))).error.usage;
  assert.deepEqual(await failed([agyStep(RUN)]), c(40, 10));
  assert.deepEqual(await failed([]), c(20, 5, { reason: 'fake reported no token counts for this run (parser agy-stream-json)' }));
});

/** One chat request through a running gateway: the answer's usage and the row. */
async function through(adapter) {
  const cfg = { auth: { enabled: true, keys: [KEY] }, adapters: {} };
  const gateway = new Gateway(cfg);
  gateway.adapters.set('fake', adapter);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keysmith-legrow-'));
  const log = new UsageLog(path.join(dir, 'usage.jsonl'));
  const server = createServer(gateway, cfg, { usage: log });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}), () => new Promise((r) => server.close(r)));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'fake/m', messages: [{ role: 'user', content: 'go' }] }),
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return { usage: body.usage, row: log.tail(1)[0], limit: log.dayTokensByAdapter().fake };
}

const GEMINI = [{ response: 'ok', stats: { models: { a: { tokens: { prompt: 100, cached: 40, candidates: 10, thoughts: 5 } }, b: { tokens: { total: 30 } } } } }];

test('through a gateway: C10 both runs, C22 an all-zero report is the estimate', async () => {
  let r = await through(cli(refused(RUN), answered(RUN)));
  assert.deepEqual(r.row.usage, c(40, 10));
  assert.deepEqual([r.row.cost, r.limit, r.row.retries], [{ usd: 0, basis: 'subscription' }, 50, 1]);
  assert.deepEqual([r.usage.prompt_tokens, r.usage.completion_tokens, r.usage.total_tokens], [40, 10, 50]);

  r = await through(cli(answered({ input_tokens: 0, output_tokens: 0 })));
  const { row } = r;
  assert.equal(row.usage, null);
  assert.match(row.usageReason, /reported no token counts/);
  assert.deepEqual([row.cost.usd, r.limit], [null, Math.ceil((row.bytesIn + row.bytesOut) / 4)]);
  assert.deepEqual([r.usage.total_tokens, r.usage.keysmith_usage], [0, 'unknown']);
});

test('through a gateway: C18 keeps every token up to the row', async () => {
  const { row } = await through(cli(GEMINI, GEMINI, { parser: 'harness-json' }));
  assert.deepEqual(row.usage, c(100, 15, { cacheRead: 40, reasoning: 5, unsplit: 30 }));
});

test('through a gateway: C11 and C18 in the limit, the spend and the answer', async () => {
  let r = await through(cli(refused(RUN), answered(undefined)));
  assert.deepEqual([r.row.usage, typeof r.row.usageReason, r.limit], [c(20, 5), 'string', 25]);
  assert.deepEqual([r.usage.prompt_tokens, r.usage.completion_tokens], [20, 5]);
  r = await through(cli(GEMINI, GEMINI, { parser: 'harness-json' }));
  assert.deepEqual([r.row.cost, r.limit, r.usage.total_tokens], [{ usd: 0, basis: 'subscription' }, 145, 145]);
});
