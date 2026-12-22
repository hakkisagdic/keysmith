import { rel } from './util.js';
import { configPath } from './config.js';
import { isKeyExpired } from './keys.js';
import { fmtUsd, windowCapLabel } from './usage.js';
import { quotaSectionHtml } from './quota-view.js';
import { ICON_LINK } from './brand.js';

/**
 * A one-screen status page at `/`. Not a product — a place to see, in a browser,
 * which adapters loaded and what the last requests cost, without opening a terminal.
 */
export function statusPage({ cfg, models, usage, usageFilter = null, spend = null, usageErrors = [], startedAt, loadErrors = {}, closed = null, aliasIssues = {}, viewer = null, keys = null, keyIssues = [], failover = null, legLatency = null, responseCache = null, quota = null }) {
  const adapters = Object.entries(cfg.adapters || {});
  const failed = Object.entries(loadErrors);
  const aliasList = Object.entries(aliasIssues);
  const logErrors = usageErrors?.length ? usageErrors : (usage?.readErrors?.() || []);
  const summary = usageSummary(usage, usageFilter);
  const spendCaps = spend ?? spendCapsOf(usage, cfg, usageFilter);
  const spendRows = spendCaps
    .map((s) => {
      const spentCell = s.error || s.spent == null
        ? `unreadable / ${esc(fmtUsd(s.cap))}`
        : `${esc(fmtUsd(s.spent))} / ${esc(fmtUsd(s.cap))}`;
      const statusCell = s.window ? esc(windowCapLabel(s)) : s.error ? `unreadable (${esc(s.error)})` : s.exceeded ? 'capped' : 'ok';
      // A windowed cap never resets: its window instead (until excluded).
      const resetsCell = s.window ? (s.window.invalid ? 'never' : `total ${esc(s.window.since)} … ${esc(s.window.until)}`) : esc(s.resetAt);
      return `<tr><td>${esc(s.target)}</td><td class="muted">${esc(s.kind)}</td><td class="n ${s.exceeded ? 'bad' : ''}">${spentCell}</td><td class="${s.exceeded ? 'bad' : 'ok'}">${statusCell}</td><td class="muted">${resetsCell}</td></tr>`;
    })
    .join('');
  // Per key: the fingerprint, never the key. Shown to an unscoped key only; a scoped one sees
  // its own line at the top instead.
  const perKey = new Map((summary.keys || []).map((k) => [k.key, k]));
  const keyRows = (keys || [])
    .map((k) => {
      const n = perKey.get(`fp:${k.fp}`) || { requests: 0, denied: 0 };
      const isExpired = k.expired ?? isKeyExpired(k.expires);
      const stateBadges = [
        k.disabled ? '<span class="bad">disabled</span>' : '',
        isExpired ? '<span class="bad">expired</span>' : '',
      ].filter(Boolean).join(' ');
      // A pattern that names nothing configured (`deny: Claude-API`) is flagged where it is read.
      const warned = (k.warnings || []).map((w) => `<br><span class="bad">! ${esc(w)}</span>`).join('');
      return `<tr><td>fp:${esc(k.fp)}${stateBadges ? ` ${stateBadges}` : ''}</td><td>${esc(k.label || '—')}</td><td${/^INVALID/.test(k.scope) ? ' class="bad"' : ''}>${esc(k.scope)}${warned}</td><td class="n">${todayCell(k)}</td><td class="n">${n.requests}</td><td class="n ${n.denied ? 'bad' : ''}">${n.denied}</td></tr>`;
    })
    .join('');
  const rows = (summary.models || [])
    .slice(0, 12)
    .map((m) => `<tr><td>${esc(m.model)}</td><td class="n">${m.requests}</td><td class="n ${m.failures ? 'bad' : ''}">${m.failures}</td><td class="n">${fmt(m.input)}</td><td class="n">${fmt(m.output)}</td><td class="n">${m.p50Ms ?? 0} / ${m.p95Ms ?? 0} ms</td><td class="n">${m.requests ? Math.round(m.msTotal / m.requests) : 0} ms</td></tr>`)
    .join('');
  return `${HEAD}
<body>
<h1>key<span>smith</span></h1>
<div class="sub">OpenAI-compatible front for the agents already on this machine · up ${humanUptime(Date.now() - startedAt)} · config <code>${esc(rel(configPath()))}</code></div>${responseCacheLine(responseCache)}
${viewer && viewer.scope && !/^unscoped/.test(viewer.scope) ? `<div class="sub">viewing as key fp:${esc(viewer.fp)}${viewer.label ? ` (${esc(viewer.label)})` : ''} — its scope: ${esc(viewer.scope)}. This page shows what that key can reach.</div>` : ''}
${viewerLine(viewer)}
${logErrors.length ? `<p class="bad">${logErrors.map((e) => `usage log unreadable: ${esc(e)}`).join('<br>')}</p>` : ''}
<div class="grid">
  <div class="card"><small>requests 24h (UTC hour)</small><b>${summary.requests}</b></div>
  <div class="card"><small>failures${summary.blocked ? ` (${summary.blocked} blocked)` : ''}</small><b class="${summary.failures ? 'bad' : 'ok'}">${summary.failures}</b></div>
  <div class="card"><small>tokens in / out</small><b>${fmt(summary.tokensIn)} / ${fmt(summary.tokensOut)}</b></div>
  <div class="card"><small>models exposed</small><b>${models.length}</b></div>
</div>
<h2>Adapters</h2>
${adapters.length ? `<div class="grid">${adapters
    .map(([id, a]) => `<div class="card"><b>${esc(id)}</b><small>${a.kind === 'cli' ? `cli · ${esc(a.bin || id)} · ${esc(a.parser || 'raw')}` : a.kind === 'decision' ? `decision · ${esc(a.baseUrl || '')}` : `http · ${esc(a.wire || 'openai')}`}<br><span class="pill">${a.disabled ? 'disabled' : closed?.adapters.includes(id) ? 'closed' : Number(a.priority ?? 100)}</span>${a.toolMode && a.toolMode !== 'off' ? ` <span class="pill">tools: ${esc(a.toolMode)}</span>` : ''}${Object.hasOwn(loadErrors, id) ? ' <span class="bad">did not load</span>' : ''}</small></div>`)
    .join('')}</div>` : '<div class="muted">none configured — run <code>keysmith add &lt;profile&gt;</code></div>'}
${closed?.problem ? `<p class="bad">shutoff file: ${esc(closed.problem)} — every source that can spend money is refused</p>` : ''}
${failed.length ? `<h2>Configured but did not load</h2><table><thead><tr><th>adapter</th><th>why</th></tr></thead><tbody>${failed
    .map(([id, msg]) => `<tr><td class="bad">${esc(id)}</td><td>${esc(msg)}</td></tr>`)
    .join('')}</tbody></table>` : ''}
${aliasList.length ? `<h2>Alias legs that can never work</h2><table><thead><tr><th>alias</th><th>why</th></tr></thead><tbody>${aliasList
    .map(([alias, problems]) => `<tr><td><b>${esc(alias)}</b></td><td>${problems.map((p) => esc(`alias "${alias}" ${p}`)).join('<br>')}</td></tr>`)
    .join('')}</tbody></table><p class="muted">Failover hides these at request time — a dead first leg just looks like a slow provider, so this page is where the typo becomes visible.</p>` : ''}
<h2>Models</h2>
<table><thead><tr><th>id</th><th>adapter</th><th>upstream</th><th>context</th></tr></thead><tbody>
${models.map((m) => `<tr><td${m.keysmith?.kind === 'alias' && aliasIssues[m.id] ? ' class="bad"' : ''}>${esc(m.id)}</td><td class="muted">${esc(m.keysmith?.adapter || '')}</td><td class="muted">${esc(m.keysmith?.upstream || '')}</td><td class="n">${contextText(m.keysmith?.contextWindow)}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">no models listed — check <code>keysmith doctor</code></td></tr>'}
</tbody></table>
${keys ? `<h2>Keys</h2><table><thead><tr><th>key</th><th>label</th><th>scope</th><th class="n">today / cap</th><th class="n">req 24h (UTC hour)</th><th class="n">denied</th></tr></thead><tbody>${keyRows}</tbody></table>${keyIssues.length ? `<p class="bad">${keyIssues.map(esc).join('<br>')}</p>` : ''}<p class="muted">A key is named by its fingerprint. <code>keysmith key scope fp:&lt;hex&gt; --deny &lt;adapter&gt;</code> narrows one, <code>--per-day N</code> caps its requests per local day; <code>keysmith key who-can &lt;adapter&gt;</code> lists the keys that reach an adapter.</p>` : ''}
${failover ? failoverSection(failover) : ''}
${legLatency ? legLatencySection(legLatency) : ''}
${quota ? quotaSectionHtml(quota, esc) : ''}
${spendRows ? `<h2>Spend caps${spendCaps.find((s) => s.month) ? ` (${esc(spendCaps.find((s) => s.month).month)})` : ''}</h2><table><thead><tr><th>target</th><th>kind</th><th class="n">spent / cap</th><th>status</th><th>resets</th></tr></thead><tbody>${spendRows}</tbody></table>` : ''}
${rows ? `<h2>Last 24h by model (rounded to the UTC hour)</h2><table><thead><tr><th>model</th><th class="n">req</th><th class="n">err</th><th class="n">in</th><th class="n">out</th><th class="n">p50 / p95</th><th class="n">avg</th></tr></thead><tbody>${rows}</tbody></table>` : ''}
<p class="muted">Keys never leave this machine's config. <code>Authorization: Bearer &lt;key&gt;</code> is required on /v1. This page takes the key once, through its form, and keeps a cookie that opens this page alone for an hour.</p>
</body></html>`;
}

/** The 24 h request summary the status page and the panel both show. */
export function usageSummary(usage, usageFilter = null) {
  return usage?.summarize?.(undefined, usageFilter) || { requests: 0, failures: 0, tokensIn: 0, tokensOut: 0, models: [], keys: [] };
}

/** Spend caps the status page and the panel both show. */
export function spendCapsOf(usage, cfg, usageFilter = null) {
  return usage?.spendSummary?.(cfg?.limits?.spend, { adapters: cfg?.adapters, filter: usageFilter }) || [];
}

/**
 * The status page's door. The key is posted, never put in the address: a URL is kept by
 * browser history and sync, and behind a tunnel by the edge's request logs.
 */
export function loginPage({ action = '/', failed = false } = {}) {
  return `${HEAD}
<body>
<h1>key<span>smith</span></h1>
<div class="sub">status page — the gateway key opens it</div>
<form method="post" action="${esc(action)}">
  <input type="password" name="api_key" autocomplete="current-password" placeholder="ks_…" required autofocus>
  <button type="submit">open</button>
</form>
${failed ? '<p class="bad">that key did not match</p>' : ''}
<p class="muted">The key goes in the request body, not the address. This browser gets a cookie for this page alone, good for an hour; the API still wants <code>Authorization: Bearer &lt;key&gt;</code>.</p>
</body></html>`;
}

const HEAD = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>keysmith</title>
${ICON_LINK}
<style>
 :root{color-scheme:dark} body{margin:0;padding:40px;background:#0d1017;color:#e6e9f0;font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}
 h1{font-size:20px;margin:0 0 4px} h1 span{color:#f5b83d} .sub{color:#8891a6;margin-bottom:28px}
 h2{font-size:13px;text-transform:uppercase;letter-spacing:.08em;color:#8891a6;margin:28px 0 10px}
 .grid{display:flex;flex-wrap:wrap;gap:10px}
 .card{background:#151a26;border:1px solid #232a3b;border-radius:8px;padding:10px 12px;min-width:180px}
 .card b{display:block} .card small{color:#8891a6}
 .pill{display:inline-block;padding:1px 7px;border-radius:99px;font-size:11px;border:1px solid #2e3a52;color:#9fb0d8}
 table{border-collapse:collapse;width:100%;font-size:13px} th,td{padding:6px 8px;border-bottom:1px solid #1e2433;text-align:left}
 .n{text-align:right} .bad{color:#ff7b7b} .ok{color:#6ee7a0} .muted{color:#8891a6}
 code{background:#151a26;padding:1px 5px;border-radius:4px}
 input,button{font:inherit;color:inherit;background:#151a26;border:1px solid #2e3a52;border-radius:6px;padding:6px 10px}
 input{width:min(28em,100%)} button{cursor:pointer}
</style></head>`;

/**
 * The Kiro credit guard and the legs requests were passed by (src/failover-report.js), for an
 * unscoped viewer: `{ guards: [{ mark, text }], skips: [{ mark, text }] }`.
 */
function failoverSection({ guards = [], skips = [] }) {
  const row = (l) => `<tr><td class="${l.mark === '✗' ? 'bad' : l.mark === '✓' ? 'ok' : 'muted'}">${esc(l.mark)}</td><td>${esc(l.text)}</td></tr>`;
  return `${guards.length ? `<h2>Kiro credit guard</h2><table><tbody>${guards.map(row).join('')}</tbody></table>` : ''}<h2>Legs passed by (24h)</h2><table><tbody>${skips.map(row).join('')}</tbody></table><p class="muted">A leg that cannot carry a request's tools, or that the credit guard holds back, is passed by and named in the usage row (<code>skippedLegs</code>). <code>keysmith doctor</code> lists which legs of each alias carry tools.</p>`;
}

function legLatencySection({ windowSize, legs }) {
  const rows = legs.map(({ target, count, p50Ms, p95Ms }) =>
    `<tr><td>${esc(target)}</td><td class="n">${count}</td><td class="n">${p50Ms} ms</td><td class="n">${p95Ms} ms</td></tr>`).join('');
  return `<h2>Rolling leg latency</h2>${rows
    ? `<p class="muted">Last ${windowSize} completed attempts per leg, since startup.</p><table><thead><tr><th>leg</th><th class="n">samples</th><th class="n">p50</th><th class="n">p95</th></tr></thead><tbody>${rows}</tbody></table>`
    : '<p class="muted">No leg samples since startup.</p>'}`;
}

/**
 * One line, and only while the exact response cache is on. The numbers are the live
 * counters (`hits`, `misses`, `entries`); anything else is not shown.
 */
function responseCacheLine(stats) {
  if (!stats || typeof stats !== 'object') return '';
  const { hits, misses, entries, semanticHits } = stats;
  if (![hits, misses, entries].every((n) => Number.isInteger(n) && n >= 0)) return '';
  const semantic = Number.isInteger(semanticHits) && semanticHits >= 0 ? `, ${semanticHits} semantic hits` : '';
  return `\n<div class="sub">response cache: ${hits} hits / ${misses} misses, ${entries} entries${semantic}</div>`;
}

/** A viewer key's own daily cap, per-minute limit, expiry and disabled state. */
function viewerLine(viewer) {
  if (!viewer) return '';
  const isExpired = viewer.expired ?? isKeyExpired(viewer.expires);
  const extra = [
    viewer.perMinute != null ? `${Number(viewer.perMinute)} request${viewer.perMinute === 1 ? '' : 's'}/minute` : '',
    viewer.expires ? (isExpired ? `<span class="bad">expired (${esc(viewer.expires)})</span>` : `expires ${esc(viewer.expires)}`) : '',
    viewer.disabled ? '<span class="bad">disabled</span>' : '',
  ].filter(Boolean).join(' · ');
  if (viewer.perDay != null) {
    return `<div class="sub">this key today: <b class="${(viewer.today?.requests || 0) >= viewer.perDay ? 'bad' : 'ok'}">${viewer.today?.requests || 0} of ${Number(viewer.perDay)}</b> requests${viewer.today?.refused ? `, ${viewer.today.refused} refused over the cap` : ''} — the count starts again at local midnight.${extra ? ` · ${extra}` : ''}</div>`;
  }
  return extra ? `<div class="sub">this key: ${extra}</div>` : '';
}

/** A key's requests today, with its daily cap, per-minute limit and expiry/disabled state when set. */
function todayCell(k) {
  const n = k.today?.requests || 0;
  const isExpired = k.expired ?? isKeyExpired(k.expires);
  const parts = [];
  if (k.perDay == null) {
    parts.push(String(n));
  } else {
    const over = n >= k.perDay;
    parts.push(`<span class="${over ? 'bad' : ''}">${n} / ${Number(k.perDay)}</span>`);
    if (k.today?.refused) parts.push(`<span class="bad">${k.today.refused} refused</span>`);
  }
  if (k.perMinute != null) parts.push(`<span class="muted">${Number(k.perMinute)}/min</span>`);
  if (k.expires && !isExpired) parts.push(`<span class="muted">expires ${esc(k.expires)}</span>`);
  if (k.expires && isExpired) parts.push(`<span class="bad">expired ${esc(k.expires)}</span>`);
  return parts.join('<br>');
}

/**
 * Context length for the models table. A finite positive number is its integer form.
 * Null and undefined are blank. Anything else is escaped and cut to 24 characters,
 * so an upstream `/models` value cannot write markup into this page.
 */
function contextText(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return String(Math.trunc(value));
  if (value == null) return '';
  return esc(String(value)).slice(0, 24);
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}
function fmt(n) {
  if (n == null) return '—';
  n = n || 0;
  return n > 1e6 ? (n / 1e6).toFixed(1) + 'M' : n > 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n);
}
export function humanUptime(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d`;
}
