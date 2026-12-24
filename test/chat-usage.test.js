/** `keysmith chat` spends real money on a metered source, so it must leave a usage row (the spend cap reads those rows). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

function chat(env, ...args) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, 'chat', ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (c) => (out += c));
    p.stderr.on('data', (c) => (err += c));
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

for (const stream of [false, true]) {
  test(`keysmith chat${stream ? ' --stream' : ''} records a usage row with the reported cost`, async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-chat-usage-'));
    const upstream = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const usage = { prompt_tokens: 6, completion_tokens: 2, total_tokens: 8, cost: 0.000004 };
        if (JSON.parse(raw || '{}').stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage })}\n\n`);
          return res.end('data: [DONE]\n\n');
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage }));
      });
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    t.after(() => { upstream.close(); return fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}); });
    const config = path.join(home, 'config.json');
    const cfg = { port: 8787, auth: { enabled: false, keys: [] }, adapters: { paid: { kind: 'http', wire: 'openai', baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`, apiKey: 'FAKE-test-key-0123456789', costBasis: 'metered', reportsCost: true, explicitOnly: true } } };
    fs.writeFileSync(config, JSON.stringify(cfg), { mode: 0o600 });
    const data = path.join(home, 'data');
    const env = { ...process.env, HOME: home, KEYSMITH_CONFIG: config, KEYSMITH_DATA: data };
    const r = await chat(env, 'paid/m', 'say ok', ...(stream ? ['--stream'] : []));
    assert.equal(r.code, 0, r.err);
    const file = path.join(data, 'usage.jsonl');
    assert.ok(fs.existsSync(file), 'chat left no usage log at all');
    const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const row = rows.at(-1);
    assert.equal(row.adapter, 'paid');
    assert.equal(row.status, 'ok');
    assert.equal(row.cost.usd, 0.000004);
    assert.equal(row.cost.basis, 'metered');
    assert.equal(row.face, 'cli');
  });
}
