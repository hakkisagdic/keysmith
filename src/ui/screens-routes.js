// The panel's routing screen: aliases and virtual models, plus the dry-run route explainer.
// Read structure and the two writers share `applyAliasEdit` with `keysmith alias`, so the panel
// enforces the same rules; a paid or explicit-only leg needs an explicit `confirm: true`.
import { applyAliasEdit, AliasAdminError, AliasConfirmError, legAdapter } from '../alias-admin.js';
import { aliasAllowsExplicitOnly, aliasLegs, isLocalOnlyAlias } from '../config.js';
import { sourcesJson } from './screens-read.js';

const TIERS = ['simple', 'medium', 'complex', 'congested'];

const normJson = (v) => JSON.stringify(v && typeof v === 'object' ? Object.keys(v).sort().map((k) => [k, v[k]]) : v ?? null);

/** State one leg would be in right now: open, closed (unconfigured/disabled) or breaker. */
function legState(row) {
  if (!row) return 'closed';
  if (row.health && String(row.health.state).startsWith('breaker')) return 'breaker';
  return row.enabled ? 'open' : 'closed';
}

function legView(byId, target, adapterId = legAdapter(target), model = '') {
  const row = byId.get(adapterId) || null;
  return {
    target: String(target),
    adapter: adapterId,
    model: String(model || ''),
    state: legState(row),
    paid: !!row?.paid,
    explicitOnly: !!row?.explicitOnly,
  };
}

/** Problems for aliases and virtual models as the saved document defines them. */
function issueView(gateway, doc) {
  const empty = { alias: {}, virtual: {} };
  if (!gateway) return empty;
  if (doc === gateway.cfg) {
    return { alias: gateway.aliasIssues || {}, virtual: gateway.virtualModelIssues || {} };
  }
  const prior = gateway.cfg || {};
  const cfg = Object.create(prior);
  cfg.aliases = doc.aliases || {};
  cfg.aliasPolicy = doc.aliasPolicy || {};
  cfg.adapters = doc.adapters || prior.adapters || {};
  cfg.virtualModels = doc.virtualModels || prior.virtualModels || {};
  cfg.pricing = doc.pricing || prior.pricing;
  const view = Object.create(gateway);
  view.cfg = cfg;
  try {
    return { alias: view.aliasIssues || {}, virtual: view.virtualModelIssues || {} };
  } catch {
    return empty;
  }
}

function rawVirtual(name, raw) {
  const legsOf = (list) => (Array.isArray(list) ? list : []).map((leg) => ({ target: String(leg), adapter: legAdapter(leg), model: String(leg).split('/').slice(1).join('/') }));
  const tiers = {};
  for (const t of TIERS) tiers[t] = legsOf(raw?.tiers?.[t]);
  const rules = (Array.isArray(raw?.rules) ? raw.rules : []).map((r, i) => ({
    name: r?.name || `rules[${i}]`,
    label: r?.label || null,
    match: r?.match === undefined ? [] : [].concat(r.match).map(String),
    unless: r?.unless === undefined ? [] : [].concat(r.unless).map(String),
    maxChars: r?.maxChars ?? null,
    noTools: r?.noTools === true,
    noMedia: r?.noMedia === true,
    noCode: r?.noCode === true,
  }));
  return {
    name,
    classifier: typeof raw?.classifier === 'string' ? raw.classifier : raw?.classifier?.model || null,
    tiers,
    rules,
    loadGate: raw?.loadGate ?? null,
    stickySeconds: raw?.stickySeconds ?? null,
  };
}

function specVirtual(spec) {
  const leg = (l) => ({ target: l.target, adapter: l.adapterId, model: l.model });
  const tiers = {};
  for (const t of TIERS) tiers[t] = (spec.tierLegs?.[t] || []).map(leg);
  return {
    name: spec.name,
    classifier: spec.classifier,
    tiers,
    rules: (spec.rules || []).map((r) => ({
      name: r.name,
      label: r.label,
      match: (r.match || []).map((p) => p.source),
      unless: (r.unless || []).map((p) => p.source),
      maxChars: r.maxChars,
      noTools: r.noTools === true,
      noMedia: r.noMedia === true,
      noCode: r.noCode === true,
    })),
    loadGate: spec.loadGate ?? null,
    stickySeconds: spec.stickySeconds ?? null,
  };
}

/**
 * `{ canWrite, restartRequired, aliases, virtualModels, adapterStates }` for `/ui/api/routes`.
 * Adapter health and breaker state come from the running gateway; chains and policies come from
 * the saved document (`doc`, a fresh `loadConfig` when available) so a saved-but-not-reloaded
 * edit is shown as it will be after a restart.
 */
export function routesJson({ gateway, cfg, doc = cfg, canWrite = false }) {
  const docAliases = doc?.aliases && typeof doc.aliases === 'object' ? doc.aliases : {};
  const docVirtual = doc?.virtualModels && typeof doc.virtualModels === 'object' ? doc.virtualModels : {};
  const sources = (() => {
    try {
      return sourcesJson({ gateway, cfg: doc }).sources;
    } catch {
      return [];
    }
  })();
  const byId = new Map(sources.map((s) => [s.id, s]));
  const issues = issueView(gateway, doc);
  const liveAliases = gateway?.cfg?.aliases || {};

  const aliases = Object.keys(docAliases).sort().map((name) => {
    let chain = [];
    try {
      chain = aliasLegs(doc, name);
    } catch {}
    return {
      name,
      legs: chain.map((target) => legView(byId, target)),
      allowExplicitOnly: aliasAllowsExplicitOnly(doc, name),
      localOnly: isLocalOnlyAlias(doc, name),
      savedOnly: !Object.hasOwn(liveAliases, name),
      issues: issues.alias[name] || [],
    };
  });

  const names = [...new Set([...Object.keys(docVirtual), ...(gateway?.virtualModels ? [...gateway.virtualModels.keys()] : [])])].sort();
  const virtualModels = [];
  for (const name of names) {
    const raw = Object.hasOwn(docVirtual, name) ? docVirtual[name] : null;
    let view = raw ? rawVirtual(name, raw) : null;
    let error = null;
    let savedOnly = true;
    try {
      if (gateway?.isVirtualModel?.(name)) {
        savedOnly = !raw;
        // A live spec is only for the live document; a saved-but-new entry is shown as written.
        if (!savedOnly && normJson(raw) === normJson(gateway.cfg?.virtualModels?.[name])) view = specVirtual(gateway.getVirtualSpec(name));
      }
    } catch (e) {
      error = e?.message || String(e);
    }
    if (!view) continue;
    const decorated = { ...view, savedOnly, error, issues: savedOnly ? [] : issues.virtual[name] || [] };
    const tiers = {};
    for (const t of TIERS) tiers[t] = (decorated.tiers[t] || []).map((l) => legView(byId, l.target, l.adapter, l.model));
    virtualModels.push({ ...decorated, tiers });
  }

  const adapterStates = sources.map((s) => ({
    id: s.id,
    kind: s.kind,
    enabled: s.enabled,
    state: legState(s),
    costBasis: s.costBasis,
    paid: !!s.paid,
    explicitOnly: !!(doc?.adapters?.[s.id]?.explicitOnly || s.explicitOnly),
  }));

  return {
    canWrite: !!canWrite,
    restartRequired: normJson({ a: doc?.aliases, p: doc?.aliasPolicy }) !== normJson({ a: gateway?.cfg?.aliases, p: gateway?.cfg?.aliasPolicy }),
    aliases,
    virtualModels,
    adapterStates,
  };
}


const TEXT = { open: 'açık', closed: 'kapalı', breaker: 'kesici' };

/**
 * The two POST routes. `ctx` is the shell's getter bag (`configFile()`, `gateway`, `reloadKeys()`).
 * `{ handles, run }` mirrors the other panel writers.
 */
export function createRouteWriter(ctx) {
  const routes = new Set(['/ui/api/routes/alias', '/ui/api/routes/explain']);

  function explain(body) {
    const target = typeof body.target === 'string' ? body.target.trim() : '';
    const prompt = typeof body.prompt === 'string' ? body.prompt : '';
    if (!target) return { status: 400, payload: { error: 'target: bir sanal model ya da takma ad seçin' } };
    if (prompt.length > 8000) return { status: 400, payload: { error: 'prompt en çok 8000 karakter' } };
    if (!ctx.gateway || typeof ctx.gateway.explainRoute !== 'function') return { status: 503, payload: { error: 'ağ geçidi hazır değil' } };
    return Promise.resolve()
      .then(() => ctx.gateway.explainRoute(target, prompt, { offline: true }))
      .then((explanation) => ({
        status: 200,
        payload: {
          explanation,
          note: 'kuru deneme: sınıflandırıcı çağrılmadı, kullanım günlüğüne satır yazılmadı',
        },
      }))
      .catch((e) => ({ status: 400, payload: { error: e?.message || String(e) } }));
  }

  function alias(body) {
    if (!ctx.configFile?.()) return { status: 409, payload: { error: 'yapılandırma dosyası yok: bu panel dosyaya yazamaz' } };
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) return { status: 400, payload: { error: 'ad gerekli' } };
    if (body.legs !== undefined && !Array.isArray(body.legs)) return { status: 400, payload: { error: 'legs bir dizi olmalı' } };
    for (const k of ['prepend', 'append', 'drop']) {
      if (body[k] !== undefined && typeof body[k] !== 'string') return { status: 400, payload: { error: `${k} bir bacak metni olmalı` } };
    }
    const flags = [body.delete, body.force, body.allowExplicitOnly, body.noAllowExplicitOnly, body.localOnly, body.noLocalOnly, body.confirm];
    if (flags.some((f) => f !== undefined && typeof f !== 'boolean')) return { status: 400, payload: { error: 'seçenekler true/false olmalı' } };
    if (body.legs && body.legs.some((l) => typeof l !== 'string')) return { status: 400, payload: { error: 'her bacak bir metin olmalı' } };

    const spec = {
      name,
      fromPanel: true,
      confirm: body.confirm === true,
      delete: body.delete === true,
      force: body.force === true,
      allowExplicitOnly: body.allowExplicitOnly === true ? true : undefined,
      noAllowExplicitOnly: body.noAllowExplicitOnly === true ? true : undefined,
      localOnly: body.localOnly === true ? true : undefined,
      noLocalOnly: body.noLocalOnly === true ? true : undefined,
      prepend: typeof body.prepend === 'string' ? body.prepend : undefined,
      append: typeof body.append === 'string' ? body.append : undefined,
      drop: typeof body.drop === 'string' ? body.drop : undefined,
    };
    const legList = Array.isArray(body.legs) ? body.legs.map((l) => l.trim()).filter(Boolean) : null;
    if (legList && !legList.length) return { status: 400, payload: { error: 'en az bir bacak gerekli' } };
    if (legList) spec.legs = legList;

    return import('../key-admin.js')
      .then(({ applyKeyChange }) => {
        const file = ctx.configFile();
        const r = applyKeyChange(file, (doc) => applyAliasEdit(doc, spec), {
          backup: true,
          signal: () => ctx.reloadKeys?.(),
        });
        const result = r.result;
        return {
          status: 200,
          payload: {
            ok: true,
            name,
            chain: result.chain,
            deleted: !!result.deleted,
            allowExplicitOnly: !!result.allowExplicitOnly,
            localOnly: !!result.localOnly,
            backup: !!r.backup,
            reloaded: !!r.signalled,
            restartRequired: true,
            warning: 'kaydedildi; çalışan ağ geçidi yeniden başlayınca etkinleşir',
          },
        };
      })
      .catch((e) => {
        if (e instanceof AliasConfirmError) return { status: 409, payload: { error: e.message, needsConfirm: true } };
        if (e instanceof AliasAdminError) return { status: 400, payload: { error: e.message } };
        throw e;
      });
  }

  return {
    limit: 64 * 1024,
    handles: (route) => routes.has(route),
    run: (route, body) => (route === '/ui/api/routes/explain' ? explain(body) : alias(body)),
  };
}

/** Inline styles for the routing screen's pills and forms; the shell appends this to its CSS. */
export const ROUTES_CSS = `
.pill{display:inline-block;padding:1px 7px;border-radius:99px;font-size:11px;font-weight:700;border:1px solid var(--line);margin:1px 2px}
.pill-open{border-color:var(--ok);color:var(--ok)}.pill-closed{color:var(--mut)}.pill-breaker{border-color:var(--bad);color:var(--bad)}
.form{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:6px 0 12px}.form input[type=text]{min-width:11em}
.hint{font-size:12px;color:var(--mut)}pre{white-space:pre-wrap;margin:0}
`;

/** Inline JS for the routing screen; `routesView` is called from the shell's view switch. */
export const ROUTES_JS = `
var TIERS=['simple','medium','complex','congested'];
var TEXT_STATE=${JSON.stringify(TEXT)};
function pill(l){var s=el('span','pill pill-'+(l.state||'closed'),l.target);s.title='durum: '+(l.state||'closed')+(l.paid?' · ücretli':'')+(l.explicitOnly?' · explicit-only':'');return s}
function legsCell(legs){var w=el('span');legs.forEach(function(l,i){if(i)w.appendChild(document.createTextNode(' → '));w.appendChild(pill(l))});return w}
function issueCell(list){if(!list.length)return{t:'—',cls:'mut'};var d=el('div');list.forEach(function(p){d.appendChild(el('div','bad',p))});return{node:d}}
function optCell(a){var w=el('span');if(a.allowExplicitOnly)w.appendChild(el('span','badge paid','explicit'));if(a.localOnly)w.appendChild(el('span','badge','local-only'));if(a.savedOnly)w.appendChild(el('span','badge mut','kaydedildi'));return w}
function postJson(p,b){return fetch(p,{method:'POST',credentials:'same-origin',headers:{'x-csrf-token':csrf,'content-type':'application/json'},body:JSON.stringify(b)}).then(function(r){return r.json().then(function(j){return{status:r.status,json:j}})})}
function routesView(d){
  main.replaceChildren();
  var err=el('p','bad','');
  main.appendChild(el('p',d.restartRequired?'bad':'ok',d.restartRequired?'Bekleyen değişiklik var: çalışan ağ geçidi yeniden başlayınca etkinleşir.':'Dosya ile çalışan yapılandırma aynı.'));
  if(!d.canWrite)main.appendChild(el('p','mut','Bu panel yapılandırma dosyasına yazamıyor; yalnız okuma.'));
  main.appendChild(err);
  main.appendChild(el('h2','','Takma adlar (alias)'));
  var loaded=null,startEdit=null;
  if(d.canWrite){
    var f=el('div','form');
    var chain=[];
    function field(lbl,inp){var w=el('span');w.appendChild(el('span','hint',lbl+' '));w.appendChild(inp);return w}
    var name=el('input');name.type='text';name.placeholder='ad (ör. ucuz)';
    var addIn=el('input');addIn.type='text';addIn.placeholder='agy/model';
    var addBtn=el('button','','ekle');
    var chainBox=el('div','chain');
    var chkE=el('input');chkE.type='checkbox';
    var chkL=el('input');chkL.type='checkbox';
    var chkF=el('input');chkF.type='checkbox';
    var chkC=el('input');chkC.type='checkbox';
    function box(lbl,chk){var w=el('label','hint');w.appendChild(chk);w.appendChild(document.createTextNode(' '+lbl));return w}
    var save=el('button','','zinciri kaydet');
    var policy=el('button','','seçenekleri uygula');
    function refreshPolicy(){policy.disabled=!(loaded&&name.value.trim()===loaded.name)}
    function renderChain(){
      chainBox.replaceChildren();
      chain.forEach(function(leg,i){
        var row=el('div','legrow');row.appendChild(el('span','',(i+1)+'. '+leg+' '));
        var up=el('button','','yukarı'),dn=el('button','','aşağı'),rm=el('button','','çıkar');
        up.disabled=i===0;dn.disabled=i===chain.length-1;
        up.addEventListener('click',function(){if(i>0){var t=chain[i-1];chain[i-1]=chain[i];chain[i]=t;renderChain()}});
        dn.addEventListener('click',function(){if(i<chain.length-1){var t=chain[i+1];chain[i+1]=chain[i];chain[i]=t;renderChain()}});
        rm.addEventListener('click',function(){chain.splice(i,1);renderChain()});
        row.appendChild(up);row.appendChild(dn);row.appendChild(rm);chainBox.appendChild(row)});
      if(!chain.length)chainBox.appendChild(el('span','hint','zincir boş'))
    }
    addBtn.addEventListener('click',function(){splitLegs(addIn.value).forEach(function(l){chain.push(l)});addIn.value='';renderChain()});
    name.addEventListener('input',refreshPolicy);
    startEdit=function(a){loaded={name:a.name,allowExplicitOnly:!!a.allowExplicitOnly,localOnly:!!a.localOnly};name.value=a.name;chain=a.legs.map(function(l){return l.target});chkE.checked=loaded.allowExplicitOnly;chkL.checked=loaded.localOnly;renderChain();refreshPolicy()};
    function send(body,done){err.textContent='';postJson('/ui/api/routes/alias',body).then(function(r){if(r.status>=400){var m=r.json.error||('HTTP '+r.status);if(r.json.needsConfirm)m+=' (onay kutusunu işaretleyin)';err.textContent=m;return}done&&done()}).catch(function(){err.textContent='istek başarısız'})}
    save.addEventListener('click',function(){send({name:name.value.trim(),legs:chain.slice(),allowExplicitOnly:chkE.checked||undefined,localOnly:chkL.checked||undefined,confirm:chkC.checked,force:chkF.checked},load)});
    policy.addEventListener('click',function(){
      if(!loaded||name.value.trim()!==loaded.name)return;
      var body={name:loaded.name},diff=false;
      if(chkE.checked!==loaded.allowExplicitOnly){diff=true;if(chkE.checked)body.allowExplicitOnly=true;else body.noAllowExplicitOnly=true}
      if(chkL.checked!==loaded.localOnly){diff=true;if(chkL.checked)body.localOnly=true;else{if(!window.confirm('"'+loaded.name+'" için yalnız-yerel kilidi kaldırılsın mı? Bu takma ad dış kaynaklara gidebilir.'))return;body.noLocalOnly=true}}
      if(!diff)return;
      send(body,load)});
    f.appendChild(field('ad',name));
    f.appendChild(chainBox);
    f.appendChild(field('bacak ekle',addIn));f.appendChild(addBtn);
    f.appendChild(box('explicit-only bacaklara izin',chkE));
    f.appendChild(box('yalnız yerel',chkL));
    f.appendChild(box('ücretli/kısıtlı bacağı onayla',chkC));
    f.appendChild(box('force: takılı olmayanı yine de kaydet',chkF));
    f.appendChild(save);f.appendChild(policy);
    renderChain();refreshPolicy();
    main.appendChild(f);
  }
  main.appendChild(d.aliases.length?table(['ad','zincir','seçenekler','uyarılar','işlem'],d.aliases.map(function(a){
    var acts=el('span');
    if(d.canWrite){var eb=el('button','','düzenle');eb.addEventListener('click',function(){startEdit(a)});acts.appendChild(eb);var b=el('button','','sil');b.addEventListener('click',function(){if(!window.confirm('"'+a.name+'" silinsin mi?'))return;err.textContent='';postJson('/ui/api/routes/alias',{name:a.name,delete:true}).then(function(r){if(r.status>=400){err.textContent=r.json.error||('HTTP '+r.status);return}load()})});acts.appendChild(b)}
    return[{t:a.name},legsCell(a.legs),optCell(a),issueCell(a.issues),acts]
  })):el('p','mut','Takma ad yok.'));
  main.appendChild(el('h2','','Sanal modeller'));
  main.appendChild(d.virtualModels.length?table(['ad','sınıflandırıcı','katmanlar','uyarılar'],d.virtualModels.map(function(v){
    var tiers=el('span');TIERS.forEach(function(t){var list=v.tiers[t]||[];if(!list.length&&t!=='simple'&&t!=='medium'&&t!=='complex')return;tiers.appendChild(el('span','hint',t+': '));tiers.appendChild(legsCell(list));tiers.appendChild(el('div'))});
    var nm=el('span','',v.name);if(v.savedOnly){nm.appendChild(document.createTextNode(' '));nm.appendChild(el('span','badge mut','kaydedildi'))}
    if(v.error){var e=el('div','bad',v.error);return[{node:nm},v.classifier||'—',{node:tiers},{node:e}]}
    var rules=v.rules.length?el('div','hint',v.rules.map(function(r){return (r.name||'')+'→'+(r.label||'')}).join(' · ')):null;
    var tierNode=el('div');tierNode.appendChild(tiers);if(rules)tierNode.appendChild(rules);
    return[{node:nm},{t:v.classifier||'—',cls:'wrap'},{node:tierNode},issueCell(v.issues)]
  })):el('p','mut','Sanal model yok.'));
  main.appendChild(el('h2','','Dene (kuru)'));
  var df=el('div','form');
  var sel=el('select');
  var opts=[];
  d.virtualModels.forEach(function(v){opts.push({name:v.name,saved:!!v.savedOnly})});
  d.aliases.forEach(function(a){opts.push({name:a.name,saved:!!a.savedOnly})});
  opts.forEach(function(o){var x=el('option','',o.saved?o.name+' (yeniden başlatınca)':o.name);x.value=o.name;if(o.saved)x.disabled=true;sel.appendChild(x)});
  var firstLive=opts.filter(function(o){return !o.saved})[0];if(firstLive)sel.value=firstLive.name;
  var ta=el('textarea');ta.rows=3;ta.cols=50;ta.placeholder='önek/örnek istem';
  var go=el('button','','dene');
  var pre=el('pre','mut','');
  go.addEventListener('click',function(){pre.textContent='çalışıyor…';postJson('/ui/api/routes/explain',{target:sel.value,prompt:ta.value}).then(function(r){if(r.status>=400){pre.textContent=r.json.error||('HTTP '+r.status);return}var e=r.json.explanation;var lines=['seçilen: '+n(e.chosen),'etiket: '+n(e.label)+' · gerekçe: '+n(e.reason),'model: '+n(e.model),'adaylar: '+((e.candidates||[]).join(' → ')||'—'),'atlanan: '+((e.skipped||[]).join('; ')||'—'),'gecikme: '+n(e.latency)+' ms','kuru: '+(e.dryRun?'evet':'hayır')];pre.textContent=lines.join('\\n')})});
  df.appendChild(sel);df.appendChild(ta);df.appendChild(go);
  main.appendChild(df);main.appendChild(pre);
  main.appendChild(el('h2','','Kaynak durumu'));
  main.appendChild(d.adapterStates.length?table(['kaynak','tür','durum','costBasis'],d.adapterStates.map(function(s){
    var name=el('span','',s.id);if(s.paid){name.appendChild(document.createTextNode(' '));name.appendChild(el('span','badge paid','ÜCRETLİ'))}
    if(s.explicitOnly){name.appendChild(document.createTextNode(' '));name.appendChild(el('span','badge mut','explicit-only'))}
    return[{node:name},s.kind,{t:TEXT_STATE[s.state]||s.state,cls:s.state==='open'?'ok':(s.state==='breaker'?'bad':'mut')},s.costBasis]
  })):el('p','mut','Kaynak yok.'));
}
function splitLegs(raw){return String(raw||'').split(/[\\s,]+/).filter(Boolean)}
`;
