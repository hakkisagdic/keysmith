/** FAB-5758: tokens a refusal reports were spent. They are in its row and priced, whatever the status and the path. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';

const KEY = 'FAKE-ks-0123456789';
const tools = [{ type: 'function', function: { name: 'look', parameters: { type: 'object', properties: {} } } }];
const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

for (const status of [400, 429, 502, 503]) {
  test(`usage in the body of a ${status} is counted, with and without tools, streamed and not`, async (t) => {
    const upstream = http.createServer((req, res) => {
      req.resume();
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'FAKE refusal' }, usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 } }));
    });
    const cfg = {
      auth: { enabled: true, keys: [{ key: KEY }] },
      adapters: { a: { kind: 'http', wire: 'openai', baseUrl: `http://127.0.0.1:${await listen(upstream)}/v1`, apiKey: 'FAKE-key', models: ['m'] } },
      pricing: { 'a/m': { input: 1, output: 2 } },
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-refusal-usage-'));
    const usage = new UsageLog(path.join(dir, 'usage.jsonl'), { pricing: cfg.pricing });
    const server = createServer(new Gateway(cfg, { log: () => {}, usage }), cfg, { usage, log: () => {} });
    const port = await listen(server);
    t.after(() => {
      for (const s of [server, upstream]) { s.closeAllConnections(); s.close(); }
      fs.rmSync(dir, { recursive: true, force: true });
    });
    for (const more of [{}, { tools }, { stream: true }, { stream: true, tools }]) {
      const at = Object.keys(more).join('+') || 'plain';
      const before = usage.readAll().length;
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'a/m', messages: [{ role: 'user', content: 'hi' }], ...more }),
      });
      await res.text();
      const rows = usage.readAll().slice(before);
      assert.equal(rows.length, 1, at);
      assert.deepEqual([rows[0].usage, rows[0].cost], [{ input: 120, output: 30, cacheRead: 0, cacheWrite: 0 }, { usd: 0.00018, basis: 'metered' }], at);
    }
  });
}
