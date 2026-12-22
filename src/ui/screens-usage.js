// Usage, spend-cap and request-log screens (/ui/api/usage, /ui/api/log, /ui/api/log.csv) plus the
// spend-cap write path (/ui/api/spend, /ui/api/spend/clear). Numbers and metadata only: usage rows
// never carry prompt or completion bodies, and logRow() projects an explicit 10-column allow-list.
import { TAIL_RING_MAX, RECENT_STATUSES, entryFilter, fmtUsd, legFields, parseFilterNumber } from '../usage.js';
import { rowCounts } from '../leg-usage.js';
import { effectiveCostBasis } from './screens-read.js';
import { applySpendChange, clearSpend, recordSpendChange, setSpend, SpendAdminError } from '../spend-admin.js';

/** A raise or a first cap without `confirm: true`: answered as 409 so the file is left untouched. */
class SpendConfirmError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SpendConfirmError';
  }
}

export const PAGE_SIZE = 100;

export const USAGE_TABS = [
  { id: 'adapter', label: 'Kaynak' },
  { id: 'key', label: 'Anahtar' },
  { id: 'model', label: 'Model' },
];

export const USAGE_WINDOWS = [
  { hours: 24, label: '24 saat' },
  { hours: 168, label: '7 gün' },
  { hours: 720, label: '30 gün' },
];

export const LOG_COLUMNS = [
  'zaman',
  'anahtar',
  'kaynak',
  'model',
  'takma_ad',
  'durum',
  'gecikme_ms',
  'token',
  'maliyet',
  'onbellek_isabeti',
];

const TAB_ALIASES = { kaynak: 'adapter', adapter: 'adapter', anahtar: 'key', key: 'key', model: 'model' };
const FILTER_PARAMS = ['status', 'tag', 'key', 'model', 'min_cost', 'min_ms'];
const CSV_GUARD = /^[\s]*[=+\-@]|^[\t\r]/;

export function tabOf(raw) {
  return TAB_ALIASES[String(raw || 'adapter').toLowerCase()] || 'adapter';
}

export function hoursOf(raw) {
  const n = Number(raw);
  return USAGE_WINDOWS.some((w) => w.hours === n) ? n : 24;
}

export function pageOf(raw) {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : 1;
}

function splitModel(row) {
  const s = typeof row?.model === 'string' ? row.model : '';
  const i = s.indexOf('/');
  return i < 0 ? { adapter: null, model: s } : { adapter: s.slice(0, i), model: s.slice(i + 1) };
}

export function sourceOf(row) {
  return row?.adapter || row?.source || splitModel(row).adapter || null;
}

export function modelOf(row) {
  const sent = row?.upstreamModel && !String(row.model || '').includes('/') ? row.upstreamModel : null;
  return row?.resolvedModel || sent || row?.model || splitModel(row).model || null;
}

export function aliasOf(row, cfg = null) {
  if (typeof row?.alias === 'string' && row.alias) return row.alias;
  if (typeof row?.virtual === 'string' && row.virtual && row.virtual !== row.model) return row.virtual;
  if (typeof row?.resolvedModel === 'string' && row.resolvedModel && row.model && row.resolvedModel !== row.model) return row.model;
  if (row?.upstreamModel && row.model && row.model !== row.adapter && modelOf(row) !== row.model) return row.model; // the name it was asked under, also once the alias is gone
  if (cfg?.aliases && typeof row?.model === 'string' && Object.hasOwn(cfg.aliases, row.model)) return row.model;
  return null;
}

export function timestampText(ts) {
  if (typeof ts !== 'string' || !ts) return '—';
  return ts.replace('T', ' ').replace(/\.\d+Z$/, 'Z');
}

/** The request's own counts as the log shows them: null for one the row does not have. */
function shownCounts(row) {
  if (!row?.usage || typeof row.usage !== 'object') return null;
  // Before `own`, a reason beside failed legs was about the answer alone, not about these counts.
  const usageReason = row.own || !row.failedLegs?.length ? row.usageReason : null;
  const { input, output, cacheRead, unsplit, reason } = rowCounts({ usage: row.usage, usageReason });
  const known = (n) => (n === 0 && (reason || (unsplit > 0 && input + output === 0)) ? null : n);
  return { input: known(input), output: known(output), cacheRead, unsplit };
}

export function tokenText(row) {
  const c = shownCounts(row);
  if (!c) return '—';
  const split = c.unsplit && c.input == null && c.output == null ? '' : `${c.input ?? '?'} / ${c.output ?? '?'}`;
  return [split, c.unsplit ? `${c.unsplit} toplam` : ''].filter(Boolean).join(' + ');
}

/** A row's cost: subscriptions say "abonelik", unpriced rows say "fiyatsız", never "$0.00". */
export function costText(cost) {
  if (!cost || typeof cost !== 'object') return 'bilinmiyor';
  if (cost.basis === 'subscription') return 'abonelik';
  if (cost.basis === 'unpriced' || cost.usd == null || !Number.isFinite(Number(cost.usd))) return 'fiyatsız';
  return cost.partial ? `en az ${fmtUsd(cost.usd)}` : fmtUsd(cost.usd);
}

export function cacheText(row) {
  if (row?.cache === 'hit') return 'isabet';
  const c = shownCounts(row);
  if (c?.input > 0 && c.cacheRead > 0) return `${((c.cacheRead / c.input) * 100).toFixed(1)}%`;
  return '—';
}

/** Whether a group's dollars leave something out: a request, or a failed leg, without a price. */
const unpricedIn = (g) => g?.unpricedRequests > 0 || g?.unpricedLegs > 0;

/** The metered sum of a group: "en az" when a cost in it is only a lower bound, `*` when something in it has no price. */
function sumText(g) {
  if (unpricedIn(g) && Number(g.meteredUsd) === 0 && !g.lowerBoundCosts) return 'fiyatsız';
  return `${g.lowerBoundCosts ? 'en az ' : ''}${fmtUsd(g.meteredUsd)}${unpricedIn(g) ? '*' : ''}`;
}

export function isSubscriptionGroup(group, { cfg = null, gateway = null } = {}) {
  const id = group?.adapter ?? splitModel({ model: group?.model }).adapter;
  const raw = id && cfg?.adapters && typeof cfg.adapters === 'object' ? cfg.adapters[id] : null;
  const inst = id && gateway?.adapters?.get ? gateway.adapters.get(id) || null : null;
  if (raw || inst) {
    const kind = inst?.kind || raw?.kind || (raw?.baseUrl ? 'http' : 'cli');
    return effectiveCostBasis(raw, inst, kind) === 'subscription';
  }
  return (Number(group?.meteredUsd) || 0) === 0 && Number(group?.listUsd) > 0 && !unpricedIn(group) && !group?.lowerBoundCosts;
}

export function bucketCostText(group, opts = {}) {
  if (isSubscriptionGroup(group, opts)) return 'abonelik';
  if (group?.meteredUsd == null) return 'bilinmiyor';
  return sumText(group);
}

/** Allow-listed projection of one usage log row for JSON/UI display (no prompt or body fields). */
export function logRow(row, cfg = null) {
  const cost = row?.cost && typeof row.cost === 'object' ? row.cost : null;
  const counts = shownCounts(row);
  return {
    ts: typeof row?.ts === 'string' ? row.ts : null,
    tsText: timestampText(row?.ts),
    key: typeof row?.key === 'string' ? row.key : null,
    source: sourceOf(row),
    model: modelOf(row),
    alias: aliasOf(row, cfg),
    status: typeof row?.status === 'string' ? row.status : null,
    ms: typeof row?.ms === 'number' && Number.isFinite(row.ms) ? row.ms : null,
    tokensIn: counts?.input ?? null,
    tokensOut: counts?.output ?? null,
    ...(counts?.unsplit ? { tokensUnsplit: counts.unsplit } : {}),
    tokensText: tokenText(row),
    costUsd: cost && typeof cost.usd === 'number' && Number.isFinite(cost.usd) ? cost.usd : null,
    costBasis: typeof cost?.basis === 'string' ? cost.basis : null,
    costText: costText(cost),
    cacheText: cacheText(row),
  };
}

function spendStatusText(s) {
  if (s.window) {
    if (s.window.invalid) return `geçersiz pencere (${s.window.invalid})`;
    const map = {
      open: 'uygun',
      spent: 'tavana ulaştı',
      'not open': 'henüz açılmadı',
      closed: 'kapandı',
      unreadable: `okunamadı (${s.error || ''})`,
    };
    return map[s.windowStatus] || (s.exceeded ? 'tavana ulaştı' : 'uygun');
  }
  if (s.error) return `okunamadı (${s.error})`;
  return s.exceeded ? 'tavana ulaştı' : 'uygun';
}

function spendRow(s) {
  const spentText = s.error || s.spent == null
    ? `okunamadı / ${fmtUsd(s.cap)}`
    : `${fmtUsd(s.spent)} / ${fmtUsd(s.cap)}`;
  const resetsText = s.window
    ? (s.window.invalid ? 'hiç' : `${s.window.since} … ${s.window.until}`)
    : (s.resetAt || '—');
  return {
    target: s.target,
    kind: s.kind,
    editable: s.kind === 'adapter',
    spent: s.spent ?? null,
    cap: s.cap ?? null,
    exceeded: !!s.exceeded,
    error: s.error ? String(s.error) : null,
    spentText,
    statusText: spendStatusText(s),
    resetsText,
  };
}

/** JSON payload for `GET /ui/api/usage`. Uses `fromDays: true` to stay consistent with `/v1/keysmith/usage`. */
export function usageJson({ usage, cfg = {}, keys = [], gateway = null, now = () => Date.now(), params = new URLSearchParams(), canWrite = false }) {
  const by = tabOf(params.get('by') ?? params.get('tab'));
  const hours = hoursOf(params.get('hours'));
  const nowMs = typeof now === 'function' ? now() : Number(now);

  const report = usage?.query?.({ by: [by], hours, now: nowMs, fromDays: true }) || {
    groups: [],
    totals: { requests: 0, failures: 0, refused: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, meteredUsd: 0, listUsd: 0, unpricedRequests: 0, p50Ms: 0, p95Ms: 0 },
  };

  const groups = (report.groups || []).map((g) => {
    const subscription = isSubscriptionGroup(g, { cfg, gateway });
    return {
      key: g[by] ?? g.group ?? '—',
      adapter: g.adapter ?? null,
      model: g.model ?? null,
      requests: g.requests || 0,
      failures: g.failures || 0,
      refused: g.refused || 0,
      ...legFields(g),
      input: g.input ?? null,
      output: g.output ?? null,
      cacheRead: g.cacheRead ?? null,
      cacheWrite: g.cacheWrite ?? null,
      meteredUsd: g.meteredUsd ?? null,
      listUsd: g.listUsd ?? null,
      meteredText: bucketCostText(g, { cfg, gateway }),
      listText: g.listUsd == null ? '—' : fmtUsd(g.listUsd),
      subscription,
      unpricedRequests: g.unpricedRequests || 0,
      p50Ms: g.p50Ms ?? 0,
      p95Ms: g.p95Ms ?? 0,
    };
  });

  const rt = report.totals || {};
  const allSub = groups.length > 0 && groups.every((g) => g.subscription) && (Number(rt.meteredUsd) || 0) === 0;
  let totalMeteredText;
  if (allSub) totalMeteredText = 'abonelik';
  else if (rt.meteredUsd == null) totalMeteredText = 'bilinmiyor';
  else totalMeteredText = sumText(rt);

  let spendRaw = [];
  try {
    const adapterCaps = usage?.spendSummary?.(cfg?.limits?.spend, { adapters: cfg?.adapters }) || [];
    const keyCaps = usage?.keySpendSummary?.(keys || []) || [];
    spendRaw = [...adapterCaps, ...keyCaps];
  } catch {
    spendRaw = [];
  }

  return {
    by,
    hours,
    tabs: USAGE_TABS,
    windows: USAGE_WINDOWS,
    spendCanWrite: !!canWrite,
    totals: {
      requests: rt.requests || 0,
      failures: rt.failures || 0,
      refused: rt.refused || 0,
      ...legFields(rt),
      input: rt.input ?? null,
      output: rt.output ?? null,
      cacheRead: rt.cacheRead ?? null,
      cacheWrite: rt.cacheWrite ?? null,
      meteredUsd: rt.meteredUsd ?? null,
      listUsd: rt.listUsd ?? null,
      meteredText: totalMeteredText,
      listText: rt.listUsd == null ? '—' : fmtUsd(rt.listUsd),
      unpricedRequests: rt.unpricedRequests || 0,
      p50Ms: rt.p50Ms ?? 0,
      p95Ms: rt.p95Ms ?? 0,
    },
    groups,
    spend: spendRaw.map(spendRow),
    usageErrors: (usage?.readErrors?.() || []).map(String),
  };
}

function parseLogFilters(params) {
  const filters = {};
  for (const name of FILTER_PARAMS) {
    const v = params.get(name);
    if (v !== null && v !== '') filters[name] = v;
  }
  const spec = {};
  if (filters.status !== undefined) spec.status = filters.status;
  if (filters.tag !== undefined) spec.tag = filters.tag;
  if (filters.key !== undefined) spec.key = filters.key;
  if (filters.model !== undefined) spec.model = filters.model;
  if (filters.min_cost !== undefined) {
    const n = parseFilterNumber(filters.min_cost);
    if (n === null) throw new Error('min_cost 0 veya daha büyük bir USD sayısı olmalı');
    spec.minCostUsd = n;
  }
  if (filters.min_ms !== undefined) {
    const n = parseFilterNumber(filters.min_ms);
    if (n === null) throw new Error('min_ms 0 veya daha büyük bir milisaniye sayısı olmalı');
    spec.minMs = n;
  }
  const pred = Object.keys(spec).length ? entryFilter(spec) : null;
  return { filters, spec, pred };
}

/** JSON payload for `GET /ui/api/log` (100 rows per page, shared `entryFilter` validation). */
export function logJson({ usage, cfg = {}, params = new URLSearchParams() }) {
  let parsed;
  try {
    parsed = parseLogFilters(params);
  } catch (err) {
    return { status: 400, payload: { error: err.message, filters: {}, statuses: RECENT_STATUSES } };
  }

  const all = usage && typeof usage.tail === 'function' ? usage.tail(TAIL_RING_MAX, parsed.pred) : [];
  const total = all.length;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(pageOf(params.get('page')), totalPages);
  const start = (page - 1) * PAGE_SIZE;
  const entries = all.slice(start, start + PAGE_SIZE).map((r) => logRow(r, cfg));
  const unpriced = Object.hasOwn(parsed.spec, 'minCostUsd') && parsed.pred ? parsed.pred.unpriced : 0;

  return {
    status: 200,
    payload: {
      page,
      pageSize: PAGE_SIZE,
      total,
      totalPages,
      unpriced,
      filters: parsed.filters,
      statuses: RECENT_STATUSES,
      columns: LOG_COLUMNS,
      entries,
    },
  };
}

function csvCell(value) {
  if (value == null) return '';
  let text = String(value);
  if (CSV_GUARD.test(text)) text = `'${text}`;
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

/** Request log as CSV with the exact 10 columns and spreadsheet-formula protection. */
export function usageCsv(entries = [], cfg = null) {
  const lines = [LOG_COLUMNS.join(',')];
  for (const row of entries) {
    const isProjected = row && Object.hasOwn(row, 'tsText') && Object.hasOwn(row, 'tokensText');
    const r = isProjected ? row : logRow(row, cfg);
    const split = r.tokensIn != null || r.tokensOut != null ? `${r.tokensIn ?? ''}/${r.tokensOut ?? ''}` : '';
    const tok = [split, r.tokensUnsplit ? `${r.tokensUnsplit} toplam` : ''].filter(Boolean).join(' + ');
    lines.push([
      csvCell(r.tsText === '—' ? '' : r.tsText),
      csvCell(r.key || ''),
      csvCell(r.source || ''),
      csvCell(r.model || ''),
      csvCell(r.alias || ''),
      csvCell(r.status || ''),
      csvCell(r.ms ?? 0),
      csvCell(tok),
      csvCell(r.costText),
      csvCell(r.cacheText),
    ].join(','));
  }
  return `${lines.join('\n')}\n`;
}

export function logCsvResponse({ usage, cfg = {}, params = new URLSearchParams() }) {
  let parsed;
  try {
    parsed = parseLogFilters(params);
  } catch (err) {
    return { status: 400, error: err.message };
  }
  const all = usage && typeof usage.tail === 'function' ? usage.tail(TAIL_RING_MAX, parsed.pred) : [];
  return { status: 200, csv: usageCsv(all, cfg) };
}

/** This month's metered spend for `source` on `doc`'s caps: `{ spent, error }`. */
function monthSpendOf(usage, doc, source) {
  try {
    const rows = usage?.spendSummary?.(doc?.limits?.spend, { adapters: doc?.adapters }) || [];
    const row = rows.find((r) => r.kind === 'adapter' && r.target === source);
    return { spent: row?.spent ?? null, error: row?.error ? String(row.error) : null };
  } catch (e) {
    return { spent: null, error: e?.message || String(e) };
  }
}

/**
 * The spend-cap write side, on the CLI's own rule set (src/spend-admin.js). `ctx` is the panel's
 * bag: `configFile()`, `reloadKeys()`, `usage`. Lowering a cap is free; raising it, setting one
 * where none was and clearing one need `confirm: true`. `run(route, body, session)` answers
 * `{ status, payload }`; `handles(route)` says whether a route is one of ours.
 */
export function createSpendWriter(ctx) {
  const ROUTES = new Set(['/ui/api/spend', '/ui/api/spend/clear']);

  const writeWarnings = (r) => r.warnings.map((w) => w.message);

  function record(kind, source, usd, warnings) {
    try {
      recordSpendChange({ kind, source, usd });
      return true;
    } catch (e) {
      warnings.push(`kayıt satırı yazılamadı: ${e.code || e.message}`);
      return false;
    }
  }

  return {
    handles: (route) => ROUTES.has(route),
    run(route, body, session) {
      const file = ctx.configFile?.();
      if (!file) return { status: 409, payload: { error: 'yapılandırma dosyası yok: panel harcama tavanı yazamaz' } };
      const source = typeof body?.source === 'string' ? body.source : '';
      try {
        if (route === '/ui/api/spend/clear') {
          let removed = false;
          let was = null;
          const r = applySpendChange(file, (d) => {
            const res = clearSpend(d, source);
            was = res.result.was ?? null;
            removed = !!res.result.removed;
            if (removed && body?.confirm !== true) throw new SpendConfirmError(`${source} tavanını kaldırmak için onay gerekir (confirm: true)`);
            return res;
          }, { backup: true, signal: () => ctx.reloadKeys?.() });
          if (!removed) return { status: 200, payload: { ok: true, source, usd: null, was, removed: false, warnings: [] } };
          const warnings = writeWarnings(r);
          const recorded = record('spend.clear', source, null, warnings);
          return { status: 200, payload: { ok: true, source, usd: null, was, removed: true, backup: !!r.backup, recorded, reloaded: r.signalled, warnings } };
        }
        let usd = null;
        let was = null;
        const r = applySpendChange(file, (d) => {
          const res = setSpend(d, source, body?.usd);
          was = res.result.was;
          usd = res.result.usd;
          if ((was == null || usd > was) && body?.confirm !== true) {
            throw new SpendConfirmError(`${source} tavanını ${was == null ? 'koymak' : 'yükseltmek'} için onay gerekir (confirm: true)`);
          }
          return res;
        }, { backup: true, signal: () => ctx.reloadKeys?.() });
        const warnings = writeWarnings(r);
        const month = monthSpendOf(ctx.usage, r.doc, source);
        if (month.error) warnings.push(`bu ayın harcaması okunamadı (${month.error})`);
        else if (month.spent != null && usd <= month.spent) warnings.push('bu kaynak hemen durur');
        const recorded = record('spend.set', source, usd, warnings);
        return { status: 200, payload: { ok: true, source, usd, was, cap: usd, backup: !!r.backup, recorded, reloaded: r.signalled, warnings } };
      } catch (e) {
        if (e instanceof SpendConfirmError) return { status: 409, payload: { error: e.message } };
        if (e instanceof SpendAdminError) return { status: 400, payload: { error: e.message } };
        return { status: 500, payload: { error: 'yapılandırma dosyası okunamadı ya da yazılamadı' } };
      }
    },
  };
}

export const USAGE_CSS = `
.bar{display:flex;flex-wrap:wrap;gap:12px;align-items:center;margin:12px 0}.seg{display:flex;gap:6px;flex-wrap:wrap}
.seg button[aria-pressed=true]{border-color:var(--acc);color:var(--acc)}
.lf{display:flex;flex-wrap:wrap;gap:8px;align-items:flex-end;margin:10px 0}.lf label{display:grid;gap:3px;font-size:12px;color:var(--mut)}
.lf input,.lf select{width:11em}a.btn{display:inline-block;font:inherit;color:inherit;background:var(--card);border:1px solid var(--line);border-radius:6px;padding:6px 12px;text-decoration:none}
.num{text-align:right}.pager{display:flex;gap:8px;align-items:center;margin:12px 0}
@media (max-width:480px){.lf label{width:100%}.lf input,.lf select{width:100%}}`;

/** Inside the shell's IIFE: uses its `el`, `get`, `n`, `card`, `table`, `main`, `load`. */
export const USAGE_JS = `
var uTab='adapter',uHours=24,lPage=1,lFilt={status:'',tag:'',key:'',model:'',min_cost:'',min_ms:''};
function qstr(obj){var p=new URLSearchParams();Object.keys(obj).forEach(function(k){if(obj[k]!==''&&obj[k]!=null)p.set(k,String(obj[k]))});var s=p.toString();return s?'?'+s:''}
function usageApiPath(){return'/ui/api/usage'+qstr({by:uTab,hours:uHours})}
function logApiPath(){return'/ui/api/log'+qstr({status:lFilt.status,tag:lFilt.tag,key:lFilt.key,model:lFilt.model,min_cost:lFilt.min_cost,min_ms:lFilt.min_ms,page:lPage})}
function logCsvPath(){return'/ui/api/log.csv'+qstr({status:lFilt.status,tag:lFilt.tag,key:lFilt.key,model:lFilt.model,min_cost:lFilt.min_cost,min_ms:lFilt.min_ms})}
function tokCell(i,o){return i==null&&o==null?'—':n(i)+' / '+n(o)}
var spendMsg=null;
function spost(p,b){return fetch(p,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json','x-csrf-token':csrf},body:JSON.stringify(b)}).then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||('HTTP '+r.status));return j})})}
function sdone(p,b,ok){spost(p,b).then(function(j){spendMsg={ok:true,t:ok+(j.warnings&&j.warnings.length?' — '+j.warnings.join('; '):'')+(j.reloaded===false?' (canlı yükleme olmadı)':'')};load()}).catch(function(e){spendMsg={ok:false,t:e.message};load()})}
function spendLab(t,inp){var l=el('label','',t);l.appendChild(inp);return l}
function spendSetForm(s){var f=el('form','kf'),ip=el('input');ip.type='number';ip.min='0';ip.step='any';ip.value=s.cap!=null?String(s.cap):'';
f.appendChild(el('h2','',s.target+' tavanı'));f.appendChild(spendLab('Yeni tavan (USD / ay)',ip));
var c=el('input');c.type='checkbox';var cl=el('label');cl.style.display='flex';cl.appendChild(c);cl.appendChild(document.createTextNode('Onay: tavanı yükseltmek ya da ilk kez koymak için işaretleyin'));f.appendChild(cl);
var sb=el('button','','Tavanı değiştir');sb.type='submit';f.appendChild(sb);
f.addEventListener('submit',function(ev){ev.preventDefault();sdone('/ui/api/spend',{source:s.target,usd:ip.value,confirm:c.checked},s.target+' tavanı '+ip.value+' USD yapıldı')});return f}
function spendClearForm(s){var f=el('form','kf');f.appendChild(el('h2','',s.target+' tavanı'));
f.appendChild(el('p','bad',s.target+' tavanı kaldırılır: bu kaynak artık bir tavanla durdurulmaz.'));
var c=el('input');c.type='checkbox';var cl=el('label');cl.style.display='flex';cl.appendChild(c);cl.appendChild(document.createTextNode('Bu tavanı kaldırmak istiyorum'));f.appendChild(cl);
var sb=el('button','','Kaldır');sb.type='submit';f.appendChild(sb);
f.addEventListener('submit',function(ev){ev.preventDefault();sdone('/ui/api/spend/clear',{source:s.target,confirm:c.checked},s.target+' tavanı kaldırıldı')});return f}
function usageView(d){main.replaceChildren();main.appendChild(el('h2','','Kullanım'));
var bar=el('div','bar'),tabs=el('div','seg'),wins=el('div','seg');
(d.tabs||[]).forEach(function(t){var b=el('button','',t.label);b.type='button';b.setAttribute('aria-pressed',String(d.by===t.id));b.addEventListener('click',function(){uTab=t.id;load()});tabs.appendChild(b)});
(d.windows||[]).forEach(function(w){var b=el('button','',w.label);b.type='button';b.setAttribute('aria-pressed',String(d.hours===w.hours));b.addEventListener('click',function(){uHours=w.hours;load()});wins.appendChild(b)});
bar.appendChild(tabs);bar.appendChild(wins);main.appendChild(bar);
if(d.usageErrors&&d.usageErrors.length){main.appendChild(el('p','bad','Kullanım günlüğü okunamadı: '+d.usageErrors.join('; ')))}
var t=d.totals||{},g=el('div','grid');
g.appendChild(card('İstek',n(t.requests)));g.appendChild(card('Hata',n(t.failures),t.failures?'bad':'ok'));
g.appendChild(card('Token (giriş / çıkış)',tokCell(t.input,t.output)));
g.appendChild(card('Ölçülen maliyet',t.meteredText||'—'));g.appendChild(card('Liste maliyeti',t.listText||'—'));
main.appendChild(g);
var dimLabel=d.by==='adapter'?'kaynak':d.by==='key'?'anahtar':'model';
main.appendChild(el('h2','','Dağılım ('+dimLabel+')'));
main.appendChild(d.groups&&d.groups.length?table([dimLabel,'istek','hata','token (giriş / çıkış)','ölçülen maliyet','liste maliyeti','p50 / p95 (ms)'],d.groups.map(function(r){
return[r.key,{t:n(r.requests),cls:'num'},{t:n(r.failures),cls:r.failures?'bad num':'num'},{t:tokCell(r.input,r.output),cls:'num'},{t:r.meteredText,cls:'num'},{t:r.listText,cls:'num'},{t:n(r.p50Ms)+' / '+n(r.p95Ms),cls:'num'}]})):el('p','mut','Bu pencerede kullanım kaydı yok.'));
main.appendChild(el('h2','','Harcama tavanları'));
if(spendMsg){main.appendChild(el('p',spendMsg.ok?'ok':'bad',spendMsg.t));spendMsg=null}
if(d.spend&&d.spend.length){
var slot=el('div'),sh=['hedef','tür','harcanan / tavan','durum','sıfırlanma'];if(d.spendCanWrite)sh.push('işlem');
var srows=d.spend.map(function(s){
var cells=[s.target,s.kind,{t:s.spentText,cls:s.exceeded?'bad num':'num'},{t:s.statusText,cls:s.exceeded||s.error?'bad':'ok'},s.resetsText];
if(d.spendCanWrite){var ac=el('span','acts');
if(s.editable){var eb=el('button','','tavanı değiştir');eb.type='button';eb.addEventListener('click',function(){slot.replaceChildren(spendSetForm(s))});
var cb=el('button','','kaldır');cb.type='button';cb.addEventListener('click',function(){slot.replaceChildren(spendClearForm(s))});ac.appendChild(eb);ac.appendChild(cb)}
cells.push({node:ac,cls:'acts'})}
return cells});
main.appendChild(table(sh,srows));main.appendChild(slot);
}else main.appendChild(el('p','mut','Tanımlı harcama tavanı yok.'));}
function logField(labelText,ctrl){var l=el('label','',labelText);l.appendChild(ctrl);return l}
function logView(d){main.replaceChildren();main.appendChild(el('h2','','İstek günlüğü'));
var f=el('form','lf');
var st=el('select');var opt0=el('option','','(tümü)');opt0.value='';st.appendChild(opt0);
(d.statuses||['ok','error','limited','blocked','denied']).forEach(function(s){var o=el('option','',s);o.value=s;st.appendChild(o)});st.value=lFilt.status;
var tg=el('input');tg.placeholder='etiket';tg.value=lFilt.tag;
var ky=el('input');ky.placeholder='fp:1234abcd';ky.value=lFilt.key;
var md=el('input');md.placeholder='kaynak/model';md.value=lFilt.model;
var mc=el('input');mc.type='number';mc.min='0';mc.step='any';mc.placeholder='0.01';mc.value=lFilt.min_cost;
var mm=el('input');mm.type='number';mm.min='0';mm.step='1';mm.placeholder='100';mm.value=lFilt.min_ms;
f.appendChild(logField('Durum',st));f.appendChild(logField('Etiket',tg));f.appendChild(logField('Anahtar',ky));
f.appendChild(logField('Model',md));f.appendChild(logField('En az maliyet ($)',mc));f.appendChild(logField('En az gecikme (ms)',mm));
var sb=el('button','','Süz');sb.type='submit';f.appendChild(sb);
var clr=el('button','','Temizle');clr.type='button';clr.addEventListener('click',function(){lFilt={status:'',tag:'',key:'',model:'',min_cost:'',min_ms:''};lPage=1;load()});f.appendChild(clr);
var dl=el('a','btn','CSV indir');dl.href=logCsvPath();dl.setAttribute('download','keysmith-istek-gunlugu.csv');f.appendChild(dl);
f.addEventListener('submit',function(ev){ev.preventDefault();lFilt={status:st.value,tag:tg.value.trim(),key:ky.value.trim(),model:md.value.trim(),min_cost:mc.value.trim(),min_ms:mm.value.trim()};lPage=1;load()});
main.appendChild(f);
if(d.error){main.appendChild(el('p','bad',d.error));return}
var info='Toplam '+n(d.total)+' kayıt · sayfa '+n(d.page)+' / '+n(d.totalPages)+(d.unpriced?' ('+d.unpriced+' fiyatsız satır hariç)':'')+' · gövde sütunu yok';
main.appendChild(el('p','mut',info));
main.appendChild(d.entries&&d.entries.length?table(['zaman','anahtar','kaynak','model','takma ad','durum','gecikme (ms)','token (giriş / çıkış)','maliyet','önbellek isabeti'],d.entries.map(function(e){
return[e.tsText,n(e.key),n(e.source),n(e.model),n(e.alias),{t:n(e.status),cls:e.status==='ok'?'ok':'bad'},{t:n(e.ms),cls:'num'},{t:e.tokensText,cls:'num'},{t:e.costText,cls:'num'},e.cacheText]})):el('p','mut','Eşleşen kayıt yok.'));
if(d.totalPages>1){var pg=el('div','pager');
var prev=el('button','','Önceki');prev.type='button';prev.disabled=d.page<=1;prev.addEventListener('click',function(){lPage=Math.max(1,d.page-1);load()});
var next=el('button','','Sonraki');next.type='button';next.disabled=d.page>=d.totalPages;next.addEventListener('click',function(){lPage=Math.min(d.totalPages,d.page+1);load()});
pg.appendChild(prev);pg.appendChild(el('span','mut','Sayfa '+d.page+' / '+d.totalPages));pg.appendChild(next);main.appendChild(pg);}}
`;
