// The management panel's shell (/ui): login, a static HTML page with a little inline JS, and the
// read-only JSON endpoints under /ui/api/. Every request passes the boundary in ./auth.js first.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { boundaryStatus, originOk, cookieValue, csrfOk, uiSessions, sessionCookie, UI_COOKIE } from './auth.js';
import { statusJson, sourcesJson } from './screens-read.js';
import { keysJson, createKeyWriter, KEY_BODY_LIMIT, KEYS_CSS, KEYS_JS } from './screens-keys.js';
import { usageJson, logJson, logCsvResponse, createSpendWriter, USAGE_CSS, USAGE_JS } from './screens-usage.js';
import { routesJson, createRouteWriter, ROUTES_CSS, ROUTES_JS } from './screens-routes.js';

const CSS = `
:root{color-scheme:light dark;--bg:#f6f7fb;--fg:#1a1f2e;--mut:#5b6478;--card:#fff;--line:#d9deea;--bad:#b3261e;--ok:#12703a;--acc:#4452d6}
@media (prefers-color-scheme:dark){:root{--bg:#0d1017;--fg:#e6e9f0;--mut:#9aa3b8;--card:#151a26;--line:#2a3247;--bad:#ff8a80;--ok:#6ee7a0;--acc:#9aa8ff}}
*{box-sizing:border-box}body{margin:0;padding:24px;background:var(--bg);color:var(--fg);font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}
h1{font-size:20px;margin:0 0 4px}h1 span{color:var(--acc)}h2{font-size:13px;text-transform:uppercase;letter-spacing:.08em;color:var(--mut);margin:24px 0 10px}
nav{display:flex;gap:8px;flex-wrap:wrap;margin:12px 0 0}nav button,button,input,select{font:inherit;color:inherit;background:var(--card);border:1px solid var(--line);border-radius:6px;padding:6px 12px}
nav button[aria-current=true]{border-color:var(--acc);color:var(--acc)}button{cursor:pointer}input{width:min(28em,100%)}
.grid{display:flex;flex-wrap:wrap;gap:10px}.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 12px;min-width:150px;flex:1 1 150px}
.card small{display:block;color:var(--mut)}.card b{font-size:18px}.tw{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:13px}
th,td{padding:6px 8px;border-bottom:1px solid var(--line);text-align:left;white-space:nowrap}td.wrap{white-space:normal}
.bad{color:var(--bad)}.ok{color:var(--ok)}.mut{color:var(--mut)}.badge{display:inline-block;padding:1px 8px;border-radius:99px;font-size:11px;font-weight:700;border:1px solid var(--line)}
.paid{background:#b3261e;border-color:#b3261e;color:#fff}@media (max-width:480px){body{padding:14px}}${KEYS_CSS}${USAGE_CSS}${ROUTES_CSS}`;

const JS = `
(function(){
var csrf='',view='status',main=document.getElementById('main');
function el(t,c,x){var e=document.createElement(t);if(c)e.className=c;if(x!==undefined)e.textContent=String(x);return e}
function get(p){return fetch(p,{credentials:'same-origin'}).then(function(r){if(r.status===401){location.reload();throw new Error('401')}return r.json()})}
function n(v){return v==null?'—':String(v)}
function up(s){var m=Math.floor(s/60);if(m<60)return m+' dk';var h=Math.floor(m/60);return h<48?h+' sa '+(m%60)+' dk':Math.floor(h/24)+' g'}
function card(l,v,c){var d=el('div','card');d.appendChild(el('small','',l));d.appendChild(el('b',c||'',v));return d}
function table(h,rows){var w=el('div','tw'),t=el('table'),th=el('thead'),tr=el('tr');h.forEach(function(x){tr.appendChild(el('th','',x))});th.appendChild(tr);t.appendChild(th);var b=el('tbody');rows.forEach(function(r){var q=el('tr');r.forEach(function(c){var d=el('td',c&&c.cls||'');if(c&&c.nodeType)d.appendChild(c);else if(c&&c.node)d.appendChild(c.node);else d.textContent=c&&c.t!==undefined?c.t:n(c);q.appendChild(d)});b.appendChild(q)});t.appendChild(b);w.appendChild(t);return w}
${KEYS_JS}
${USAGE_JS}
${ROUTES_JS}
function status(d){main.replaceChildren();var g=el('div','grid');
g.appendChild(card('Çalışma süresi',up(d.uptimeS)));g.appendChild(card('İstek (24 sa)',d.requests24h));g.appendChild(card('Hata (24 sa)',d.failures24h,d.failures24h?'bad':'ok'));
g.appendChild(card('Token giriş / çıkış',d.tokensIn+' / '+d.tokensOut));
g.appendChild(card('Önbellek',d.responseCache?d.responseCache.hits+' isabet / '+d.responseCache.misses+' ıska, '+d.responseCache.entries+' kayıt':'kapalı'));
main.appendChild(g);
main.appendChild(el('h2','','Devre kesiciler'));
main.appendChild(d.breakers.length?table(['kaynak','durum','ardışık hata','yeniden deneme (ms)','tetik'],d.breakers.map(function(b){return[b.adapter,{t:b.state,cls:b.state==='closed'?'ok':'bad'},b.consecutiveFailures+'/'+b.failureThreshold,b.retryAfterMs,b.trips]})):el('p','mut','Devre kesici kaydı yok.'));
main.appendChild(el('h2','','Yükleme hataları'));
var errs=d.loadErrors.map(function(e){return[{t:e.adapter,cls:'bad'},{t:e.why,cls:'wrap'}]}).concat(d.usageErrors.map(function(e){return[{t:'kullanım günlüğü',cls:'bad'},{t:e,cls:'wrap'}]}));
main.appendChild(errs.length?table(['nerede','neden'],errs):el('p','ok','Yok.'));}
function sources(d){main.replaceChildren();main.appendChild(el('h2','','Kaynaklar'));
main.appendChild(table(['kaynak','tür','durum','sağlık','modeller','costBasis'],d.sources.map(function(s){
var name=el('span','',s.id);if(s.paid){name.appendChild(document.createTextNode(' '));name.appendChild(el('span','badge paid','ÜCRETLİ'))}
var h=s.health.state+(s.health.path?' ('+s.health.path+')':'');
return[{node:name},s.kind,{t:s.enabled?'açık':'kapalı',cls:s.enabled?'ok':'mut'},{t:h,cls:s.health.state==='ok'?'ok':(s.health.state==='disabled'?'mut':'bad')},{t:s.models.join(', ')||'—',cls:'wrap'},s.costBasis]})));}
function apiPath(v){return v==='usage'?usageApiPath():v==='log'?logApiPath():'/ui/api/'+v}
function load(){get(apiPath(view)).then(function(d){({status:status,sources:sources,routes:routesView,keys:keysView,usage:usageView,log:logView})[view](d)}).catch(function(){})}
document.querySelectorAll('nav button[data-v]').forEach(function(b){b.addEventListener('click',function(){view=b.getAttribute('data-v');document.querySelectorAll('nav button[data-v]').forEach(function(x){x.setAttribute('aria-current',String(x===b))});load()})});
document.getElementById('logout').addEventListener('click',function(){fetch('/ui/api/logout',{method:'POST',credentials:'same-origin',headers:{'x-csrf-token':csrf}}).then(function(){location.reload()})});
get('/ui/api/session').then(function(s){csrf=s.csrf;document.getElementById('who').textContent=s.label||('fp:'+s.fp);load();setInterval(function(){if(view==='status')load()},10000)});
})();`;

const sha = (s) => `'sha256-${crypto.createHash('sha256').update(s).digest('base64')}'`;
const CSP = `default-src 'self'; script-src ${sha(JS)}; style-src ${sha(CSS)}; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;
const HTML_HEADERS = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': CSP, 'x-content-type-options': 'nosniff' };
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
const CSV_HEADERS = { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="keysmith-istek-gunlugu.csv"', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function shellPage() {
  return `<!doctype html>
<html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>keysmith · panel</title><style>${CSS}</style></head>
<body><h1>key<span>smith</span> panel</h1><div class="mut">yönetici: <span id="who"></span></div>
<nav><button type="button" data-v="status" aria-current="true">Canlı durum</button><button type="button" data-v="sources" aria-current="false">Kaynaklar</button><button type="button" data-v="routes" aria-current="false">Yönlendirme</button><button type="button" data-v="keys" aria-current="false">Anahtarlar</button><button type="button" data-v="usage" aria-current="false">Kullanım</button><button type="button" data-v="log" aria-current="false">İstek günlüğü</button><button type="button" id="logout">Çıkış</button></nav>
<div id="main"></div><script>${JS}</script></body></html>`;
}

function loginPage({ failed = '' } = {}) {
  return `<!doctype html>
<html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>keysmith · giriş</title><style>${CSS}</style></head>
<body><h1>key<span>smith</span> panel</h1><div class="mut">yönetici anahtarı gerekir</div><h2>Giriş</h2>
<form method="post" action="/ui/login"><input type="password" name="api_key" autocomplete="current-password" placeholder="ks_…" required autofocus> <button type="submit">aç</button></form>
${failed ? `<p class="bad">${esc(failed)}</p>` : ''}
<p class="mut">Anahtar adreste değil, istek gövdesinde gider. Oturum 30 dakika sürer.</p></body></html>`;
}

function send(res, status, headers, body) {
  res.writeHead(status, headers);
  res.end(body);
}
const sendJson = (res, status, payload, extra = {}) => send(res, status, { ...JSON_HEADERS, ...extra }, JSON.stringify(payload));
const queryParams = (req) => { try { return new URL(req.url || '/', 'http://panel.local').searchParams; } catch { return new URLSearchParams(); } };

/**
 * Build the /ui handler. `ctx` is a bag of getters so a config reload is seen:
 * `{ gateway, cfg, usage, now, startedAt, authOn(), keys(), matchKey(entries, candidate), isExpired(expires, now), responseCache, configFile(), reloadKeys(), quotaToday(fp) }`.
 */
export function createUiHandler(ctx) {
  const sessions = uiSessions(ctx.now);
  const sessionOf = (req) => sessions.get(cookieValue(req, UI_COOKIE), ctx.keys(), (exp) => ctx.isExpired(exp, ctx.now()));

  const keyWriter = createKeyWriter(ctx);
  const spendWriter = createSpendWriter(ctx);
  const routeWriter = createRouteWriter(ctx);

  async function readBody(req, limit = 4096) {
    let body = '';
    for await (const c of req) {
      body += c;
      if (body.length > limit) return null;
    }
    return body;
  }

  async function login(req, res) {
    if (!originOk(req)) return send(res, 403, HTML_HEADERS, loginPage({ failed: 'köken (Origin) uyuşmuyor' }));
    const body = await readBody(req);
    if (body === null) return send(res, 413, HTML_HEADERS, loginPage({ failed: 'istek çok büyük' }));
    const candidate = new URLSearchParams(body).get('api_key') || '';
    const entry = ctx.authOn() ? ctx.matchKey(ctx.keys(), candidate) : null;
    if (!entry) return send(res, 401, HTML_HEADERS, loginPage({ failed: 'bu anahtar eşleşmedi' }));
    if (entry.disabled || ctx.isExpired(entry.expires, ctx.now())) return send(res, 403, HTML_HEADERS, loginPage({ failed: 'bu anahtar kapalı ya da süresi dolmuş' }));
    if (!entry.admin) return send(res, 403, HTML_HEADERS, loginPage({ failed: 'bu anahtar yönetici değil (keysmith key add --admin)' }));
    res.writeHead(303, { location: '/ui', 'cache-control': 'no-store', 'set-cookie': sessionCookie(sessions.create(entry)) });
    return res.end();
  }

  return async function handleUi(req, res, route) {
    const blocked = boundaryStatus(req);
    if (blocked) return sendJson(res, blocked, { error: blocked === 404 ? 'not found' : 'forbidden host' });

    if (route === '/ui/login') {
      if (req.method !== 'POST') return send(res, 405, { ...HTML_HEADERS, allow: 'POST' }, loginPage());
      return login(req, res);
    }
    const session = sessionOf(req);
    const api = route.startsWith('/ui/api/');

    if (!session) {
      if (api) return sendJson(res, 401, { error: 'login required' });
      if (route === '/ui' && req.method === 'GET') return send(res, 401, HTML_HEADERS, loginPage());
      return sendJson(res, 404, { error: 'not found' });
    }
    if (req.method === 'POST') {
      if (!originOk(req)) return sendJson(res, 403, { error: 'origin mismatch' });
      if (!csrfOk(session, req.headers['x-csrf-token'])) return sendJson(res, 403, { error: 'csrf token missing or wrong' });
      if (route === '/ui/api/logout') {
        sessions.drop(session.token);
        return sendJson(res, 200, { ok: true }, { 'set-cookie': sessionCookie('', 0) });
      }
      const writer = keyWriter.handles(route) ? keyWriter : spendWriter.handles(route) ? spendWriter : routeWriter.handles(route) ? routeWriter : null;
      if (writer) {
        if (!/^application\/json(\s*;|$)/i.test(req.headers['content-type'] || '')) return sendJson(res, 415, { error: 'content-type must be application/json' });
        const raw = await readBody(req, writer.limit || KEY_BODY_LIMIT);
        if (raw === null) return sendJson(res, 413, { error: 'request too large' });
        const fresh = sessionOf(req);
        if (!fresh) return sendJson(res, 401, { error: 'login required' });
        if (!csrfOk(fresh, req.headers['x-csrf-token'])) return sendJson(res, 403, { error: 'csrf token missing or wrong' });
        let body = null;
        try {
          body = JSON.parse(raw);
        } catch {}
        if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(res, 400, { error: 'JSON object expected' });
        const r = await writer.run(route, body, fresh);
        return sendJson(res, r.status, r.payload);
      }
      return sendJson(res, 404, { error: 'not found' });
    }
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
    if (spendWriter.handles(route) || routeWriter.handles(route)) return sendJson(res, 405, { error: 'method not allowed' }, { allow: 'POST' });

    if (route === '/ui') return send(res, 200, HTML_HEADERS, shellPage());
    if (route === '/ui/api/session') return sendJson(res, 200, { csrf: session.csrf, fp: session.entry.fp, label: session.entry.label });
    if (route === '/ui/api/status') {
      return sendJson(res, 200, statusJson({ gateway: ctx.gateway, cfg: ctx.cfg, usage: ctx.usage, startedAt: ctx.startedAt, responseCache: ctx.responseCache, now: ctx.now() }));
    }
    if (route === '/ui/api/sources') return sendJson(res, 200, sourcesJson({ gateway: ctx.gateway, cfg: ctx.cfg }));
    if (route === '/ui/api/routes') {
      return sendJson(res, 200, routesJson({
        gateway: ctx.gateway, cfg: ctx.cfg, doc: freshConfig(ctx), canWrite: !!ctx.configFile?.(),
      }));
    }
    if (route === '/ui/api/keys') {
      return sendJson(res, 200, keysJson({
        cfg: ctx.cfg, keys: ctx.keys(), isExpired: ctx.isExpired, now: ctx.now, quotaToday: ctx.quotaToday, selfFp: session.entry.fp, canWrite: !!ctx.configFile?.(),
      }));
    }
    if (route === '/ui/api/usage') {
      return sendJson(res, 200, usageJson({
        usage: ctx.usage, cfg: ctx.cfg, keys: ctx.keys(), gateway: ctx.gateway, now: ctx.now, params: queryParams(req), canWrite: !!ctx.configFile?.(),
      }));
    }
    if (route === '/ui/api/log' || route === '/ui/api/log.csv') {
      const params = queryParams(req);
      if (route === '/ui/api/log.csv' || params.get('format') === 'csv') {
        const r = logCsvResponse({ usage: ctx.usage, cfg: ctx.cfg, params });
        if (r.status !== 200) return sendJson(res, r.status, { error: r.error });
        return send(res, 200, CSV_HEADERS, r.csv);
      }
      const r = logJson({ usage: ctx.usage, cfg: ctx.cfg, params });
      return sendJson(res, r.status, r.payload);
    }
    return sendJson(res, 404, { error: 'not found' });
  };
}

/** The saved document when the file can be read, else the running config. */
function freshConfig(ctx) {
  const file = ctx.configFile?.();
  if (!file) return ctx.cfg;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return ctx.cfg;
  }
}
