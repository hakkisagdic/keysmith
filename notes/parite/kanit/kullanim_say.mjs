#!/usr/bin/env node
// Counts, per feature, how many usage rows keysmith itself wrote in the last 7 and 30 days.
// Read-only: reads $KEYSMITH_DATA/usage.jsonl, its closed months usage.jsonl.YYYY-MM and admin.jsonl.
// Prints counts and fixed feature ids only: never a key, a label, a prompt, an adapter or a model name.
// A file that cannot be read is reported as such (exit 2), never counted as 0.
//
//   node notes/parite/kanit/kullanim_say.mjs            # default data dir ~/.local/share/keysmith
//   KEYSMITH_DATA=/path node notes/parite/kanit/kullanim_say.mjs --json
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const data = process.env.KEYSMITH_DATA || join(homedir(), '.local/share/keysmith');
const now = Date.now();
const D7 = now - 7 * 864e5;
const D30 = now - 30 * 864e5;

// feature id -> predicate over one usage row. A closed list: anything else is not reported.
const FEATURES = {
  'route.chat': (r) => r.face === 'chat',
  'route.messages': (r) => r.face === 'messages',
  'route.responses': (r) => r.face === 'responses',
  'route.embeddings': (r) => r.face === 'embeddings',
  'route.decision': (r) => r.face === 'decision',
  'route.live-gemini': (r) => r.face === 'ws',
  'usage.record-external': (r) => r.face === 'external',
  'batch': (r) => r.batch === true,
  'stream': (r) => r.stream === true,
  'virtual.auto': (r) => !!r.virtual || (typeof r.model === 'string' && r.model.startsWith('auto/')),
  'alias.local-only': (r) => r.tag === 'local-only',
  'cache.exact-hit': (r) => r.cache === 'hit' && r.similarity === undefined,
  'cache.semantic-hit': (r) => r.cache === 'hit' && r.similarity !== undefined,
  'tools.passthrough': (r) => r.toolMode === 'passthrough',
  'tools.emulate': (r) => r.toolMode === 'emulate',
  'tools.mcp-bridge': (r) => r.toolMode === 'mcp' || !!r.bridge,
  'guard.secrets-or-pii': (r) => r.guard === 'masked' || r.guard === 'blocked',
  'guard.injection': (r) => Array.isArray(r.injection) ? r.injection.length > 0 : !!r.injection,
  'structured-output': (r) => typeof r.structuredOutput === 'string' && r.structuredOutput !== 'unchecked',
  'catalogue.source': (r) => !!r.source,
  'effort.ignored': (r) => !!r.effortIgnored,
  'session.resume': (r) => !!r.session,
  'status.limited': (r) => r.status === 'limited',
  'status.denied': (r) => r.status === 'denied',
  'status.blocked': (r) => r.status === 'blocked',
  'tagged': (r) => typeof r.tag === 'string' && r.tag !== 'local-only',
  'skip.quota': (r) => skipped(r, 'quota'),
  'skip.circuit-open': (r) => skipped(r, 'circuit_open'),
  'skip.credit-guard': (r) => skipped(r, 'credit_guard'),
  'skip.tool-mode-off': (r) => skipped(r, 'tool_mode_off'),
  'fallback.any': (r) => !!r.fallback,
  'failover.failed-legs': (r) => Array.isArray(r.failedLegs) && r.failedLegs.length > 0,
};

function skipped(r, reason) {
  return Array.isArray(r.skippedLegs) && r.skippedLegs.some((s) => s && s.reason === reason);
}

function files() {
  if (!existsSync(data)) throw Object.assign(new Error('data dir missing'), { code: 'NODATA' });
  return readdirSync(data).filter((f) => f === 'usage.jsonl' || /^usage\.jsonl\.\d{4}-\d{2}$/.test(f)).sort();
}

const out = { dataDir: 'KEYSMITH_DATA', files: 0, rows: 0, badLines: 0, firstTs: null, lastTs: null, features: {} };
for (const id of Object.keys(FEATURES)) out.features[id] = { d7: 0, d30: 0 };
let list;
try {
  list = files();
} catch (e) {
  console.error(`cannot read the data dir: ${e.code || e.name}`);
  process.exit(2);
}
if (!list.includes('usage.jsonl')) {
  console.error('usage.jsonl is missing: no count, not zero');
  process.exit(2);
}
for (const f of list) {
  let text;
  try {
    text = readFileSync(join(data, f), 'utf8');
  } catch (e) {
    console.error(`cannot read ${f}: ${e.code || e.name}`);
    process.exit(2);
  }
  out.files += 1;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch { out.badLines += 1; continue; }
    const t = Date.parse(r.ts);
    if (!Number.isFinite(t)) { out.badLines += 1; continue; }
    out.rows += 1;
    if (out.firstTs === null || t < out.firstTs) out.firstTs = t;
    if (out.lastTs === null || t > out.lastTs) out.lastTs = t;
    if (t < D30) continue;
    for (const [id, test] of Object.entries(FEATURES)) {
      if (!test(r)) continue;
      out.features[id].d30 += 1;
      if (t >= D7) out.features[id].d7 += 1;
    }
  }
}
// spend caps changed from the CLI or the panel (admin.jsonl: kind spend.set / spend.clear)
out.features['spend.admin'] = { d7: 0, d30: 0 };
const admin = join(data, 'admin.jsonl');
if (existsSync(admin)) {
  for (const line of readFileSync(admin, 'utf8').split('\n')) {
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    const t = Date.parse(r.ts);
    if (!Number.isFinite(t) || t < D30 || !/^spend\./.test(r.kind || '')) continue;
    out.features['spend.admin'].d30 += 1;
    if (t >= D7) out.features['spend.admin'].d7 += 1;
  }
} else {
  out.features['spend.admin'] = { d7: 'kayıt yok', d30: 'kayıt yok' };
}
out.firstTs = out.firstTs && new Date(out.firstTs).toISOString();
out.lastTs = out.lastTs && new Date(out.lastTs).toISOString();
if (process.argv.includes('--json')) {
  console.log(JSON.stringify(out, null, 1));
} else {
  console.log(`files ${out.files}, rows ${out.rows}, bad lines ${out.badLines}, ${out.firstTs} .. ${out.lastTs}`);
  for (const [id, c] of Object.entries(out.features)) console.log(`${id.padEnd(24)} 7g ${String(c.d7).padStart(6)}  30g ${String(c.d30).padStart(6)}`);
}
