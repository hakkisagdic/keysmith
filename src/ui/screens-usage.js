/**
 * Read-only usage, spend-cap and request-log screens. Everything shown comes from the usage log
 * through `usage.query`, `usage.spendSummary` and `usage.tail`; the recent list keeps the same
 * filters as `keysmith usage --tail` (`entryFilter`) and never gains a body or prompt column.
 * `renderUsageRoute` is the entry the shell mounts, and `usageCsv` is the download body.
 */
import {
  TAIL_RING_MAX,
  entryFilter,
  fmtUsd,
  parseFilterNumber,
} from '../usage.js';
import { esc, renderShell } from './shell.js';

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

const TAB_ALIASES = { kaynak: 'adapter', adapter: 'adapter', anahtar: 'key', key: 'key', model: 'model' };
const LOG_COLUMNS = ['zaman', 'anahtar', 'kaynak', 'model', 'takma_ad', 'durum', 'gecikme_ms', 'token', 'maliyet', 'onbellek_isabeti'];
const FILTER_PARAMS = ['status', 'tag', 'key', 'model', 'min_cost', 'min_ms'];

/** `tab` in the address bar (Turkish or English) -> a `usage.query` dimension. */
export function tabOf(raw) {
  return TAB_ALIASES[String(raw || 'adapter').toLowerCase()] || 'adapter';
}

/** `hours` -> one of the three offered windows; anything else is the 24-hour default. */
export function hoursOf(raw) {
  const n = Number(raw);
  return USAGE_WINDOWS.some((w) => w.hours === n) ? n : 24;
}

function pageOf(raw) {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : 1;
}

function splitModel(row) {
  const s = typeof row?.model === 'string' ? row.model : '';
  const i = s.indexOf('/');
  return i < 0 ? { adapter: null, model: s } : { adapter: s.slice(0, i), model: s.slice(i + 1) };
}

function aliasOf(row) {
  if (typeof row?.alias === 'string' && row.alias) return row.alias;
  if (typeof row?.virtual === 'string' && row.virtual && row.virtual !== row.model) return row.virtual;
  if (typeof row?.resolvedModel === 'string' && row.resolvedModel && row.model && row.resolvedModel !== row.model) return row.model;
  return null;
}

function modelOf(row) {
  return row?.resolvedModel || row?.model || splitModel(row).model || null;
}

function sourceOf(row) {
  return row?.adapter || row?.source || splitModel(row).adapter || null;
}

function tokenText(row) {
  if (!row?.usage || typeof row.usage !== 'object') return '—';
  const input = row.usage.input == null ? '?' : row.usage.input;
  const output = row.usage.output == null ? '?' : row.usage.output;
  return `${input} / ${output}`;
}

/** A row's cost: a subscription is named, an unpriced row says so, never `$0.00` for either. */
export function costText(cost) {
  if (!cost || typeof cost !== 'object') return 'bilinmiyor';
  if (cost.basis === 'subscription') return 'abonelik';
  if (cost.basis === 'unpriced' || cost.usd == null || !Number.isFinite(Number(cost.usd))) return 'fiyatsız';
  return fmtUsd(cost.usd);
}

function cacheText(row) {
  if (row?.cache === 'hit') return 'isabet';
  const input = Number(row?.usage?.input) || 0;
  const read = Number(row?.usage?.cacheRead) || 0;
  if (input > 0 && read > 0) return `${((read / input) * 100).toFixed(1)}%`;
  return '—';
}

function timestampText(ts) {
  if (typeof ts !== 'string' || !ts) return '—';
  return ts.replace('T', ' ').replace(/\.\d+Z$/, 'Z');
}

function isSubscriptionGroup(group, adapters = null) {
  const id = group?.adapter ?? splitModel({ model: group?.model }).adapter;
  const adapter = id && adapters && typeof adapters === 'object' ? adapters[id] : null;
  if (adapter && (adapter.kind === 'cli' || adapter.costBasis === 'subscription')) return true;
  // No adapter table (or the group is by key): a zero metered cost with a list price is a
  // subscription's shape. An unpriced group has no list price and is not called a subscription.
  return (Number(group?.meteredUsd) || 0) === 0 && Number(group?.listUsd) > 0 && !group?.unpricedRequests;
}

function bucketCostText(group, adapters) {
  if (isSubscriptionGroup(group, adapters)) return 'abonelik';
  if (group?.meteredUsd == null) return 'bilinmiyor';
  if (group.unpricedRequests && !group.meteredUsd) return 'fiyatsız';
  return fmtUsd(group.meteredUsd);
}

function dimensionCell(group, dim) {
  if (dim === 'key') return `${esc(group.key ?? '—')}${group.label ? ` <span class="muted">${esc(group.label)}</span>` : ''}`;
  const value = group[dim] ?? group.group ?? '—';
  return esc(value);
}

function qs(view, { filters = null, page = null, format = null } = {}) {
  const params = new URLSearchParams();
  params.set('tab', view.tab);
  params.set('hours', String(view.hours));
  if (filters) for (const name of FILTER_PARAMS) if (filters[name] != null && filters[name] !== '') params.set(name, filters[name]);
  if (page && page > 1) params.set('page', String(page));
  if (format) params.set('format', format);
  return params.toString();
}

function cardsHtml(data, adapters, filterCount) {
  const totals = data?.totals || data || {};
  const groups = data?.groups || [];
  const subscriptionOnly = groups.length > 0 && groups.every((g) => isSubscriptionGroup(g, adapters));
  const metered = subscriptionOnly ? 'abonelik' : totals.meteredUsd == null ? 'bilinmiyor' : fmtUsd(totals.meteredUsd);
  const tokens = `${totals.input == null ? '—' : totals.input} / ${totals.output == null ? '—' : totals.output}`;
  return `<div class="grid">
  <div class="card"><small>istek</small><b data-requests="${esc(totals.requests ?? 0)}">${esc(totals.requests ?? 0)}</b></div>
  <div class="card"><small>hata</small><b class="${totals.failures ? 'bad' : 'ok'}" data-failures="${esc(totals.failures ?? 0)}">${esc(totals.failures ?? 0)}</b></div>
  <div class="card"><small>token (giriş / çıkış)</small><b>${esc(tokens)}</b></div>
  <div class="card"><small>ölçülen maliyet</small><b data-metered-usd="${totals.meteredUsd == null ? '' : esc(totals.meteredUsd)}">${esc(metered)}</b></div>
  <div class="card"><small>liste maliyeti</small><b>${totals.listUsd == null ? 'bilinmiyor' : esc(fmtUsd(totals.listUsd))}</b></div>
  <div class="card"><small>günlük satır</small><b>${esc(filterCount)}</b></div>
</div>`;
}

function spendHtml(spend) {
  if (!spend?.length) return '';
  const rows = spend.map((s) => {
    const spent = s.error || s.spent == null
      ? `okunamadı / ${esc(fmtUsd(s.cap))}`
      : `${esc(fmtUsd(s.spent))} / ${esc(fmtUsd(s.cap))}`;
    const status = statusOfSpend(s);
    const resets = s.window ? (s.window.invalid ? 'asla' : `toplam ${s.window.since} … ${s.window.until}`) : s.resetAt || '—';
    return `<tr><td>${esc(s.target)}</td><td class="muted">${esc(s.kind)}</td><td class="n ${s.exceeded ? 'bad' : ''}">${spent}</td><td class="${s.exceeded ? 'bad' : 'ok'}">${esc(status)}</td><td class="muted">${esc(resets)}</td></tr>`;
  }).join('');
  return `<h2>Harcama tavanları</h2><table><thead><tr><th>hedef</th><th>tür</th><th class="n">harcanan / tavan</th><th>durum</th><th>sıfırlanma</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function groupsHtml(data, dim, adapters) {
  const groups = data?.groups || [];
  const totals = data?.totals || data || {};
  if (!groups.length) return '<p class="muted">Bu pencerede kullanım yok.</p>';
  const rows = groups.map((g) => `<tr>
    <td>${dimensionCell(g, dim)}</td>
    <td class="n">${esc(g.requests ?? 0)}</td>
    <td class="n ${g.failures ? 'bad' : ''}">${esc(g.failures ?? 0)}</td>
    <td class="n">${esc(g.input == null ? '—' : g.input)} / ${esc(g.output == null ? '—' : g.output)}</td>
    <td class="n">${esc(bucketCostText(g, adapters))}</td>
    <td class="n">${g.listUsd == null ? '—' : esc(fmtUsd(g.listUsd))}</td>
    <td class="n">${esc(g.p50Ms ?? 0)} / ${esc(g.p95Ms ?? 0)} ms</td>
  </tr>`).join('');
  return `<h2>Grup toplamları</h2><table><thead><tr><th>${esc(dim === 'key' ? 'anahtar' : dim === 'adapter' ? 'kaynak' : 'model')}</th><th class="n">istek</th><th class="n">hata</th><th class="n">token</th><th class="n">ölçülen</th><th class="n">liste</th><th class="n">p50 / p95</th></tr></thead><tbody>${rows}
    <tr><td><b>toplam</b></td><td class="n">${esc(totals.requests ?? 0)}</td><td class="n">${esc(totals.failures ?? 0)}</td><td class="n">${esc(totals.input == null ? '—' : totals.input)} / ${esc(totals.output == null ? '—' : totals.output)}</td><td class="n">${esc(bucketCostText(totals, adapters))}</td><td class="n">${totals.listUsd == null ? '—' : esc(fmtUsd(totals.listUsd))}</td><td class="n">${esc(totals.p50Ms ?? 0)} / ${esc(totals.p95Ms ?? 0)} ms</td></tr>
  </tbody></table>`;
}

function filtersHtml(view, filters, path) {
  const value = (name) => esc(filters?.[name] ?? '');
  return `<form class="filters" method="get" action="${esc(path)}">
  <input type="hidden" name="tab" value="${esc(view.tab)}">
  <input type="hidden" name="hours" value="${esc(view.hours)}">
  <label>durum<input name="status" value="${value('status')}" placeholder="ok | error | limited | blocked | denied"></label>
  <label>etiket<input name="tag" value="${value('tag')}"></label>
  <label>anahtar<input name="key" value="${value('key')}" placeholder="fp:8hex"></label>
  <label>model<input name="model" value="${value('model')}"></label>
  <label>en az USD<input name="min_cost" value="${value('min_cost')}"></label>
  <label>en az ms<input name="min_ms" value="${value('min_ms')}"></label>
  <button type="submit">Süz</button>
  <a class="windows" href="${esc(path)}?${esc(qs(view, { filters }))}">süzgeci temizle</a>
</form>`;
}

function statusOfSpend(s) {
  if (!s?.window) return s?.error ? 'okunamadı' : s?.exceeded ? 'tavan aşıldı' : 'açık';
  if (s.window.invalid) return 'geçersiz pencere';
  if (s.windowStatus === 'open') return 'açık';
  if (s.windowStatus === 'spent') return 'tavan aşıldı';
  if (s.windowStatus === 'not open') return 'henüz açılmadı';
  if (s.windowStatus === 'closed') return 'kapandı';
  return s.error ? 'okunamadı' : s.exceeded ? 'tavan aşıldı' : 'açık';
}

function logRow(row, index) {
  const model = modelOf(row);
  const alias = aliasOf(row);
  return `<tr class="log-row" data-entry-index="${index}" data-ts="${esc(row.ts)}" data-key="${esc(row.key)}" data-model="${esc(model)}" data-status="${esc(row.status)}" data-ms="${esc(row.ms ?? 0)}">
  <td>${esc(timestampText(row.ts))}</td>
  <td>${esc(row.key || '—')}</td>
  <td>${esc(sourceOf(row) || '—')}</td>
  <td>${esc(model || '—')}</td>
  <td>${esc(alias || '—')}</td>
  <td class="${row.status === 'ok' ? 'ok' : 'bad'}">${esc(row.status || '—')}</td>
  <td class="n">${esc(row.ms ?? 0)} ms</td>
  <td class="n">${esc(tokenText(row))}</td>
  <td class="n">${esc(costText(row.cost))}</td>
  <td class="n">${esc(cacheText(row))}</td>
</tr>`;
}

function logHtml(entries, view, filters, path) {
  const pages = Math.max(1, Math.ceil(entries.length / PAGE_SIZE));
  const current = Math.min(pageOf(view.page), pages);
  const start = (current - 1) * PAGE_SIZE;
  const shown = entries.slice(start, start + PAGE_SIZE);
  const rows = shown.map((row, i) => logRow(row, start + i)).join('');
  const prev = current > 1 ? `<a href="${esc(path)}?${esc(qs(view, { filters, page: current - 1 }))}">önceki</a>` : '';
  const next = current < pages ? `<a href="${esc(path)}?${esc(qs(view, { filters, page: current + 1 }))}">sonraki</a>` : '';
  return `<h2>İstek günlüğü</h2>
${filtersHtml({ ...view, page: current }, filters, path)}
<p class="sub">Gövde sütunu yoktur; kullanım satırları prompt taşımaz. <a href="${esc(path)}?${esc(qs(view, { filters, format: 'csv' }))}">CSV indir</a></p>
<table class="log" data-entry-count="${esc(entries.length)}"><thead><tr><th>zaman</th><th>anahtar</th><th>kaynak</th><th>model</th><th>takma ad</th><th>durum</th><th class="n">gecikme</th><th class="n">token</th><th class="n">maliyet</th><th class="n">önbellek isabeti</th></tr></thead><tbody>${rows || '<tr><td colspan="10" class="muted">Süzgece uyan satır yok.</td></tr>'}</tbody></table>
<div class="pager">${prev}<span>sayfa ${current} / ${pages} · ${entries.length} satır</span>${next}</div>`;
}

function tabsHtml(view, filters, path) {
  const tabs = USAGE_TABS.map((t) => {
    const open = t.id === view.tab;
    return `<a href="${esc(path)}?${esc(qs({ ...view, tab: t.id }, { filters }))}"${open ? ' class="active" aria-current="page"' : ''}>${esc(t.label)}</a>`;
  }).join('');
  const windows = USAGE_WINDOWS.map((w) => {
    const open = w.hours === view.hours;
    return `<a href="${esc(path)}?${esc(qs({ ...view, hours: w.hours }, { filters }))}"${open ? ' class="active" aria-current="page"' : ''}>${esc(w.label)}</a>`;
  }).join('');
  return `<div class="tabs">${tabs}</div><div class="windows">${windows}</div>`;
}

/**
 * The whole screen. `data` is the `usage.query` report (groups, totals), `entries` the recent
 * rows (already filtered), `spend` the `spendSummary` rows, `view` `{ tab, hours, page }`.
 */
export function renderUsageScreen({ data = {}, entries = [], spend = [], view = {}, adapters = null, filters = null, path = '/usage', viewer = null } = {}) {
  const tab = tabOf(view.tab);
  const hours = hoursOf(view.hours);
  const current = { tab, hours, page: pageOf(view.page) };
  const windowLabel = USAGE_WINDOWS.find((w) => w.hours === hours)?.label || String(hours);
  const body = `<h1>key<span>smith</span> · kullanım</h1>
<div class="sub">Son ${esc(windowLabel)} · salt okunur · kullanım satırları prompt taşımaz</div>
${tabsHtml(current, filters, path)}
${cardsHtml(data, adapters, entries.length)}
${spendHtml(spend)}
${groupsHtml(data, tab, adapters)}
${logHtml(entries, current, filters, path)}`;
  return renderShell({ title: 'Kullanım', active: 'usage', body, viewer });
}

const CSV_GUARD = /^[\s]*[=+\-@]|^[\t\r]/;

function csvCell(value) {
  if (value == null) return '';
  let text = String(value);
  if (CSV_GUARD.test(text)) text = `'${text}`;
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

/** The request log as CSV, with exactly the screen's columns and no prompt or body. */
export function usageCsv(entries = []) {
  const lines = [LOG_COLUMNS.join(',')];
  for (const row of entries) {
    lines.push([
      csvCell(timestampText(row.ts)),
      csvCell(row.key),
      csvCell(sourceOf(row) || ''),
      csvCell(modelOf(row) || ''),
      csvCell(aliasOf(row) || ''),
      csvCell(row.status || ''),
      csvCell(row.ms ?? 0),
      csvCell(row.usage ? `${row.usage.input ?? ''}/${row.usage.output ?? ''}` : ''),
      csvCell(costText(row.cost)),
      csvCell(cacheText(row)),
    ].join(','));
  }
  return `${lines.join('\n')}\n`;
}

function specFromParams(params) {
  const spec = {};
  const status = params.get('status');
  if (status != null) {
    if (!status) throw new Error('status boş olamaz');
    spec.status = status;
  }
  for (const name of ['tag', 'key', 'model']) {
    const value = params.get(name);
    if (value != null && value !== '') spec[name] = value;
  }
  const minCost = params.get('min_cost');
  if (minCost != null && minCost !== '') {
    const n = parseFilterNumber(minCost);
    if (n === null) throw new Error('min_cost 0 veya daha büyük bir USD sayısı olmalı');
    spec.minCostUsd = n;
  }
  const minMs = params.get('min_ms');
  if (minMs != null && minMs !== '') {
    const n = parseFilterNumber(minMs);
    if (n === null) throw new Error('min_ms 0 veya daha büyük bir milisaniye sayısı olmalı');
    spec.minMs = n;
  }
  return Object.keys(spec).length ? spec : null;
}

function filtersFromParams(params) {
  const out = {};
  for (const name of FILTER_PARAMS) {
    const value = params.get(name);
    if (value != null && value !== '') out[name] = value;
  }
  return Object.keys(out).length ? out : null;
}

function errorRoute(status, message) {
  const body = `<h1>key<span>smith</span> · kullanım</h1><p class="bad">${esc(message)}</p><p><a href="/usage">Kullanıma dön</a></p>`;
  return { status, contentType: 'text/html; charset=utf-8', body: renderShell({ title: 'Kullanım hatası', active: 'usage', body }) };
}

/**
 * The route entry slice 2's server mounts: `{ url, usage, cfg, filter, callerKey, path, adapters }`
 * in, `{ status, contentType, body }` out. `filter` is the viewer's own-row predicate (null for an
 * operator), exactly what `usage.query` and `usage.tail` expect. `format=csv` returns only log rows.
 */
export function renderUsageRoute({ url = '/usage', usage, cfg = {}, filter = null, callerKey = null, path = '/usage', adapters = cfg?.adapters ?? null } = {}) {
  if (!usage || typeof usage.query !== 'function') return errorRoute(500, 'Kullanım günlüğü açılmadı.');
  let parsed;
  try {
    parsed = url instanceof URL ? url : new URL(String(url), 'http://panel.local');
  } catch {
    return errorRoute(400, 'Geçersiz adres.');
  }
  const params = parsed.searchParams;
  const view = { tab: tabOf(params.get('tab')), hours: hoursOf(params.get('hours')), page: pageOf(params.get('page')) };
  const filters = filtersFromParams(params);

  let spec;
  try {
    spec = specFromParams(params);
  } catch (err) {
    return errorRoute(400, err.message);
  }

  let entriesFilter;
  try {
    entriesFilter = spec ? entryFilter(spec, filter) : filter;
  } catch (err) {
    return errorRoute(400, err.message);
  }

  let data;
  try {
    data = usage.query({ by: [view.tab], hours: view.hours, filter, fromDays: true });
  } catch (err) {
    return errorRoute(400, err.message);
  }

  let entries = [];
  try {
    entries = usage.tail(TAIL_RING_MAX, entriesFilter);
  } catch (err) {
    return errorRoute(400, err.message);
  }

  if (params.get('format') === 'csv') {
    return { status: 200, contentType: 'text/csv; charset=utf-8', body: usageCsv(entries) };
  }

  let spend = [];
  try {
    spend = usage.spendSummary(cfg?.limits?.spend, { adapters: cfg?.adapters, callerKey }) || [];
  } catch {
    spend = [];
  }

  const body = renderUsageScreen({ data, entries, spend, view, adapters, filters, path });
  return { status: 200, contentType: 'text/html; charset=utf-8', body };
}
