// Shared by the panel tests: an in-process gateway on loopback and a raw HTTP client that can set Host/Origin.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';

export async function startPanel(t, { keys, adapters = {}, configFile = null, aliases = {}, virtualModels = {}, aliasPolicy = {}, usageFile = null }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-ui-'));
  const cfg = { host: '127.0.0.1', port: 0, auth: { enabled: true, keys }, limits: {}, adapters, aliases, virtualModels, aliasPolicy };
  if (configFile) cfg._path = configFile;
  const gateway = new Gateway(cfg, { log: () => {} });
  const server = createServer(gateway, cfg, { usage: new UsageLog(usageFile || path.join(dir, 'usage.jsonl')), log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.close();
    return fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {});
  });
  const port = server.address().port;
  const req = (method, p, { headers = {}, body = null } = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) }));
    });
    r.on('error', reject);
    r.end(body);
  });
  const login = async (key) => {
    const res = await req('POST', '/ui/login', {
      headers: { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/x-www-form-urlencoded' },
      body: `api_key=${encodeURIComponent(key)}`,
    });
    const cookie = (res.headers['set-cookie'] || [])[0]?.split(';')[0] || null;
    return { res, cookie };
  };
  return { port, req, login, origin: `http://127.0.0.1:${port}`, gateway };
}
