import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { HttpAdapter } from '../src/http-adapter.js';
import { LlmError } from '../src/util.js';

function sseChunk(text) {
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`;
}

async function withSlowServer(handler, fn) {
  const timers = new Set();
  const trackTimer = (id) => {
    timers.add(id);
    return id;
  };
  const schedule = (ms, cb) => {
    const id = setTimeout(() => {
      timers.delete(id);
      cb();
    }, ms);
    id.unref?.();
    return trackTimer(id);
  };
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests++;
    const attempt = requests;
    const reqTimers = new Set();
    const after = (ms, cb) => {
      const id = schedule(ms, () => {
        reqTimers.delete(id);
        if (!res.writableEnded && !res.destroyed) cb();
      });
      reqTimers.add(id);
      return id;
    };
    res.on('close', () => {
      for (const id of reqTimers) {
        clearTimeout(id);
        timers.delete(id);
      }
      reqTimers.clear();
    });
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      handler({ req, res, attempt, body, after });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  try {
    await fn({ baseUrl, getRequests: () => requests });
  } finally {
    for (const id of timers) clearTimeout(id);
    timers.clear();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function collectDeltas(adapter, opts = {}) {
  const deltas = [];
  for await (const evt of adapter.complete({
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    ...opts,
  })) {
    if (evt.type === 'delta') deltas.push(evt.text);
  }
  return deltas;
}

function captureStderr(fn) {
  const orig = process.stderr.write;
  let out = '';
  process.stderr.write = (chunk, encoding, cb) => {
    out += typeof chunk === 'string' ? chunk : chunk.toString(encoding || 'utf8');
    if (typeof encoding === 'function') encoding();
    else if (typeof cb === 'function') cb();
    return true;
  };
  return Promise.resolve()
    .then(fn)
    .then(
      (res) => ({ res, stderr: out }),
      (err) => {
        err.capturedStderr = out;
        throw err;
      },
    )
    .finally(() => {
      process.stderr.write = orig;
    });
}

test('a. streamed response active past timeoutMs succeeds when gaps stay below streamIdleMs', async () => {
  await withSlowServer(
    ({ res, after }) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sseChunk('c0'));
      const total = 13;
      for (let i = 1; i < total; i++) {
        after(i * 50, () => {
          res.write(sseChunk(`c${i}`));
          if (i === total - 1) {
            res.end('data: [DONE]\n\n');
          }
        });
      }
    },
    async ({ baseUrl, getRequests }) => {
      const adapter = new HttpAdapter('slow-active', {
        baseUrl,
        apiKey: false,
        timeoutMs: 200,
        models: ['m'],
      });
      const deltas = await collectDeltas(adapter);
      assert.deepEqual(
        deltas,
        Array.from({ length: 13 }, (_, i) => `c${i}`),
      );
      assert.equal(getRequests(), 1);
    },
  );
});

test('b. stream that goes silent past streamIdleMs after first chunk fails with 504 idle and does not retry', async () => {
  await withSlowServer(
    ({ res, after }) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sseChunk('first'));
      // Stay open without further chunks past streamIdleMs (120ms)
      after(5_000, () => res.end('data: [DONE]\n\n'));
    },
    async ({ baseUrl, getRequests }) => {
      const adapter = new HttpAdapter('idle-drop', {
        baseUrl,
        apiKey: false,
        timeoutMs: 500,
        streamIdleMs: 120,
        timeoutRetries: 1,
        models: ['m'],
      });
      const seen = [];
      await assert.rejects(
        (async () => {
          for await (const evt of adapter.complete({
            model: 'm',
            messages: [{ role: 'user', content: 'hi' }],
          })) {
            if (evt.type === 'delta') seen.push(evt.text);
          }
        })(),
        (e) =>
          e instanceof LlmError &&
          e.status === 504 &&
          e.retriable === true &&
          /idle/i.test(e.message) &&
          /120ms/.test(e.message),
      );
      assert.deepEqual(seen, ['first']);
      assert.equal(getRequests(), 1);
    },
  );
});

test('c. first attempt silent before any event retries once and succeeds on second attempt', async () => {
  const secretUserPrompt = 'UNIQUE_PROMPT_BODY_SHOULD_NOT_BE_LOGGED';
  await withSlowServer(
    ({ res, attempt, after }) => {
      if (attempt === 1) {
        // Never sends headers or body on first attempt
        after(5_000, () => res.end());
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sseChunk('recovered'));
      res.end('data: [DONE]\n\n');
    },
    async ({ baseUrl, getRequests }) => {
      const adapter = new HttpAdapter('retry-once', {
        baseUrl,
        apiKey: false,
        timeoutMs: 150,
        timeoutRetries: 1,
        models: ['m'],
      });
      const { res: deltas, stderr } = await captureStderr(() =>
        collectDeltas(adapter, {
          messages: [{ role: 'user', content: secretUserPrompt }],
        }),
      );
      assert.deepEqual(deltas, ['recovered']);
      assert.equal(getRequests(), 2);
      const lines = stderr.trim().split('\n').filter(Boolean);
      assert.equal(lines.length, 1);
      assert.match(lines[0], /retry-once/);
      assert.match(lines[0], /attempt 1/);
      assert.ok(!stderr.includes(secretUserPrompt));
    },
  );
});

test('d. both attempts silent (headers with keepalive only, then no headers) fail with 504 budget after 2 requests', async () => {
  await withSlowServer(
    ({ res, attempt, after }) => {
      if (attempt === 1) {
        // Headers and SSE comment only, no upstream event passed on
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(': keepalive\n\n');
      }
      after(5_000, () => res.end());
    },
    async ({ baseUrl, getRequests }) => {
      const adapter = new HttpAdapter('both-silent', {
        baseUrl,
        apiKey: false,
        timeoutMs: 120,
        timeoutRetries: 1,
        models: ['m'],
      });
      await assert.rejects(
        captureStderr(() => collectDeltas(adapter)),
        (e) =>
          e instanceof LlmError &&
          e.status === 504 &&
          e.retriable === true &&
          /budget/i.test(e.message) &&
          /120ms/.test(e.message),
      );
      assert.equal(getRequests(), 2);
    },
  );
});

test('e. timeoutRetries: 0 disables retry on silent upstream and fails with 504 after 1 request', async () => {
  await withSlowServer(
    ({ after, res }) => {
      after(5_000, () => res.end());
    },
    async ({ baseUrl, getRequests }) => {
      const adapter = new HttpAdapter('no-retry', {
        baseUrl,
        apiKey: false,
        timeoutMs: 120,
        timeoutRetries: 0,
        models: ['m'],
      });
      await assert.rejects(
        collectDeltas(adapter),
        (e) =>
          e instanceof LlmError &&
          e.status === 504 &&
          e.retriable === true &&
          /budget/i.test(e.message) &&
          /120ms/.test(e.message),
      );
      assert.equal(getRequests(), 1);
    },
  );
});

test('f. continuous stream exceeding streamMaxMs fails with 504 max and does not retry', async () => {
  await withSlowServer(
    ({ res, after }) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sseChunk('t0'));
      for (let i = 1; i < 30; i++) {
        after(i * 40, () => {
          res.write(sseChunk(`t${i}`));
        });
      }
      after(5_000, () => res.end('data: [DONE]\n\n'));
    },
    async ({ baseUrl, getRequests }) => {
      const adapter = new HttpAdapter('max-cap', {
        baseUrl,
        apiKey: false,
        timeoutMs: 200,
        streamIdleMs: 200,
        streamMaxMs: 320,
        timeoutRetries: 1,
        models: ['m'],
      });
      const seen = [];
      await assert.rejects(
        (async () => {
          for await (const evt of adapter.complete({
            model: 'm',
            messages: [{ role: 'user', content: 'hi' }],
          })) {
            if (evt.type === 'delta') seen.push(evt.text);
          }
        })(),
        (e) =>
          e instanceof LlmError &&
          e.status === 504 &&
          e.retriable === true &&
          /max/i.test(e.message) &&
          /320ms/.test(e.message),
      );
      assert.ok(seen.length >= 1, 'expected at least one chunk before streamMaxMs');
      assert.equal(getRequests(), 1);
    },
  );
});

test('g. non-streamed JSON response longer than timeoutMs fails with 504', async () => {
  await withSlowServer(
    ({ res, after }) => {
      after(400, () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'too late' } }] }));
      });
    },
    async ({ baseUrl, getRequests }) => {
      const adapter = new HttpAdapter('non-stream', {
        baseUrl,
        apiKey: false,
        timeoutMs: 120,
        timeoutRetries: 0,
        models: ['m'],
      });
      await assert.rejects(
        collectDeltas(adapter),
        (e) =>
          e instanceof LlmError &&
          e.status === 504 &&
          e.retriable === true &&
          /120ms/.test(e.message),
      );
      assert.equal(getRequests(), 1);
    },
  );
});

test('h. option defaults, invalid option fallback warnings, and no retry on client abort', async () => {
  const defaults = new HttpAdapter('defaults', {
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: false,
    timeoutMs: 45_000,
    models: ['m'],
  });
  assert.equal(defaults.streamIdleMs, 45_000);
  assert.equal(defaults.streamMaxMs, 1_800_000);
  assert.equal(defaults.timeoutRetries, 1);

  const { res: bad, stderr } = await captureStderr(
    () =>
      new HttpAdapter('bad-opts', {
        baseUrl: 'http://127.0.0.1:9/v1',
        apiKey: false,
        timeoutMs: 30_000,
        streamIdleMs: 0,
        streamMaxMs: -1,
        timeoutRetries: 1.5,
        models: ['m'],
      }),
  );
  assert.equal(bad.streamIdleMs, 30_000);
  assert.equal(bad.streamMaxMs, 1_800_000);
  assert.equal(bad.timeoutRetries, 1);
  assert.match(stderr, /streamIdleMs/);
  assert.match(stderr, /streamMaxMs/);
  assert.match(stderr, /timeoutRetries/);

  const { res: badStr, stderr: strStderr } = await captureStderr(
    () =>
      new HttpAdapter('bad-str', {
        baseUrl: 'http://127.0.0.1:9/v1',
        apiKey: false,
        timeoutMs: 25_000,
        streamIdleMs: 'fast',
        models: ['m'],
      }),
  );
  assert.equal(badStr.streamIdleMs, 25_000);
  assert.match(strStderr, /streamIdleMs/);

  await withSlowServer(
    ({ after, res }) => {
      after(5_000, () => res.end());
    },
    async ({ baseUrl, getRequests }) => {
      const adapter = new HttpAdapter('abort-check', {
        baseUrl,
        apiKey: false,
        timeoutMs: 2_000,
        timeoutRetries: 1,
        models: ['m'],
      });
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), 50).unref?.();
      await assert.rejects(
        collectDeltas(adapter, { signal: ctrl.signal }),
        (e) => e instanceof LlmError && e.status === 502 && /client disconnected/.test(e.message),
      );
      assert.equal(getRequests(), 1);
    },
  );
});

test('i. keepalive SSE comments after first event reset streamIdleMs until final chunk', async () => {
  await withSlowServer(
    ({ res, after }) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sseChunk('start'));
      for (let i = 1; i <= 5; i++) {
        after(i * 50, () => res.write(': keepalive\n\n'));
      }
      after(300, () => {
        res.write(sseChunk('-end'));
        res.end('data: [DONE]\n\n');
      });
    },
    async ({ baseUrl, getRequests }) => {
      const adapter = new HttpAdapter('keepalive-stream', {
        baseUrl,
        apiKey: false,
        timeoutMs: 120,
        streamIdleMs: 120,
        streamMaxMs: 2_000,
        models: ['m'],
      });
      const deltas = await collectDeltas(adapter);
      assert.deepEqual(deltas, ['start', '-end']);
      assert.equal(getRequests(), 1);
    },
  );
});
