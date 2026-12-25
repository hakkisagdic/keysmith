// The panel's routing screen: alias chains with an editor, virtual models read-only, and a "Dene"
// box that explains a route without calling a model. Alias rules live in src/alias-admin.js, the
// same ones `keysmith alias` applies; a paid or explicit-only leg needs `confirm: true` here.
import { isDeepStrictEqual } from 'node:util';
import { AliasAdminError, AliasConfirmError, applyAliasEdit, isPaidSource, legAdapter, SECRET_REF } from '../alias-admin.js';
import { readRaw } from '../config-edit.js';
import { aliasAllowsExplicitOnly, aliasLegs, isLocalOnlyAlias } from '../config.js';
import { own } from '../gateway.js';
import { applyKeyChange, KeyAdminError } from '../key-admin.js';
import { collectConfigSecrets, redactMcpText } from '../mcp.js';
import { isPlainObject } from '../tools/model.js';
import { audit, safeId, stillSignedIn } from './screens-sources.js';
import { sourcesJson } from './screens-read.js';

const ALIAS = '/ui/api/routes/alias';
const EXPLAIN = '/ui/api/routes/explain';
const MAX_PROMPT_CHARS = 8000;

const fail = (status, error, extra = {}) => ({ status, payload: { error, ...extra } });

/** Whether the running gateway routes by the aliases `doc` holds (it reloads them without a restart). */
function aliasesLive(gateway, doc) {
  return ['aliases', 'aliasPolicy'].every((k) => isDeepStrictEqual(gateway.cfg[k] ?? {}, doc[k] ?? {}));
}

/** `value` with every text in it as the panel may show it. */
function masked(value, redact) {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((v) => masked(v, redact));
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, masked(v, redact)]));
}

/** `open`, `disabled`, `breaker` (open or probing), `load-error`, `login-refused`, `no-credit` or `missing`: what the leg's source is in now. */
function legState(row) {
  if (!row) return 'missing';
  const { state } = row.health;
  return state === 'ok' ? 'open' : state.startsWith('breaker-') ? 'breaker' : state;
}

/** One virtual model as it routes now, or as the file has it when the gateway does not run it yet. */
function virtualView(name, { running, saved, leg }) {
  const raw = [running, saved].find(isPlainObject) ?? {};
  const list = (v) => (v === undefined ? [] : [v].flat());
  return {
    name,
    classifier: typeof raw.classifier === 'string' ? raw.classifier : raw.classifier?.model ?? null,
    tiers: Object.entries(raw.tiers ?? {}).map(([tier, legs]) => ({ tier, legs: list(legs).map(leg) })),
    rules: list(raw.rules ?? undefined).filter(isPlainObject).map((r, i) => ({
      name: r.name ?? `rules[${i}]`,
      label: r.label,
      when: [
        ...list(r.match).map((p) => `/${p}/`),
        ...list(r.unless).map((p) => `/${p}/ yoksa`),
        ...(r.maxChars ? [`en çok ${r.maxChars} karakter`] : []),
        ...(r.noTools ? ['araçsız'] : []),
        ...(r.noMedia ? ['medyasız'] : []),
        ...(r.noCode ? ['kodsuz'] : []),
      ],
    })),
    live: !!running,
    restartRequired: !isDeepStrictEqual(running, saved),
  };
}

/** `/ui/api/routes`: chains from the saved config, states from what the gateway already holds (no upstream call). */
export function routesView(ctx) {
  const { gateway } = ctx;
  const file = ctx.configFile?.();
  try {
    const doc = file ? readRaw(file) : ctx.cfg;
    const { sources } = sourcesJson({ gateway, cfg: doc });
    const rows = new Map(sources.map((s) => [s.id, s]));
    const leg = (target) => {
      const id = legAdapter(target);
      return {
        target: String(target),
        source: id,
        state: legState(rows.get(id)),
        paid: isPaidSource(doc, id),
        explicitOnly: own(doc.adapters, id) && !!doc.adapters[id]?.explicitOnly,
      };
    };
    const live = aliasesLive(gateway, doc);
    const aliasIssues = live ? gateway.aliasIssues : {};
    const virtualIssues = gateway.virtualModelIssues;
    const running = gateway.cfg.virtualModels ?? {};
    const saved = doc.virtualModels ?? {};
    const secrets = collectConfigSecrets(file);
    return {
      status: 200,
      payload: masked({
        canWrite: !!file,
        live,
        aliases: Object.keys(doc.aliases ?? {}).map((name) => ({
          name,
          legs: aliasLegs(doc, name).map(leg),
          allowExplicitOnly: aliasAllowsExplicitOnly(doc, name),
          localOnly: isLocalOnlyAlias(doc, name),
          issues: aliasIssues[name] ?? [],
        })),
        virtualModels: [...new Set([...Object.keys(running), ...Object.keys(saved)])].map((name) => ({
          ...virtualView(name, { running: running[name], saved: saved[name], leg }),
          issues: virtualIssues[name] ?? [],
        })),
        legChoices: sources.filter((s) => s.enabled).flatMap((s) => s.models.map((m) => `${s.id}/${m}`)),
      }, (text) => redactMcpText(text, secrets)),
    };
  } catch {
    return fail(500, 'Yönlendirme ayarları okunamadı.');
  }
}

class BadRequest extends Error {}
class SessionGone extends Error {}

/** The alias edit a request body asks for. Unknown or wrongly typed fields are refused, never guessed. */
function aliasSpec(body) {
  const spec = { fromPanel: true };
  for (const [field, value] of Object.entries(body)) {
    if (['name', 'prepend', 'append', 'drop'].includes(field)) {
      if (typeof value !== 'string') throw new BadRequest(`${field}: metin bekleniyor`);
    } else if (['delete', 'force', 'confirm', 'allowExplicitOnly', 'noAllowExplicitOnly', 'localOnly', 'noLocalOnly'].includes(field)) {
      if (value !== true) throw new BadRequest(`${field}: yalnız true olabilir`);
    } else if (field === 'legs') {
      if (!Array.isArray(value) || !value.length) throw new BadRequest('legs: en az bir bacak gerekli');
    } else throw new BadRequest(`bilinmeyen alan: ${field}`);
    spec[field] = value;
  }
  return spec;
}

/**
 * The edit as the file means it. The screen shows a text that holds a secret masked, so a leg or name
 * already in the file may come back masked; what is new may hold no secret at all, and is not repeated.
 */
function settle(draft, spec, secrets) {
  const known = (list, value) => {
    if (list.includes(value)) return value;
    const same = list.filter((v) => redactMcpText(v, secrets) === value);
    if (same.length === 1) return same[0];
    if (same.length > 1) throw new BadRequest('Bu maskeli metin dosyada birden çok kayda uyuyor; değişikliği yapılandırma dosyasında yapın.');
    const [source, ...model] = String(value).split('/');
    // applyAliasEdit names a secret reference itself.
    if (typeof value === 'string' && !SECRET_REF.test(value) && ![value, source, model.join('/')].every((v) => safeId(v, secrets))) {
      throw new BadRequest('Takma ad ya da bacak, anahtara benzeyen bir metin içeremez.');
    }
    return value;
  };
  const name = known(Object.keys(draft.aliases ?? {}), spec.name);
  const legs = own(draft.aliases, name) ? aliasLegs(draft, name) : [];
  const out = { ...spec, name };
  for (const k of ['prepend', 'append', 'drop']) if (out[k] !== undefined) out[k] = known(legs, out[k]);
  if (Array.isArray(out.legs)) out.legs = out.legs.map((leg) => known(legs, leg));
  return out;
}

/** The two POST routes, with the `{ handles, run }` shape of the panel's other writers. */
export function createRouteWriter(ctx) {
  async function explain({ target, prompt }) {
    if (typeof target !== 'string' || !target) return fail(400, 'Bir sanal model ya da takma ad seçin.');
    if (typeof prompt !== 'string' || !prompt.trim()) return fail(400, 'Örnek metin gerekli.');
    if (prompt.length > MAX_PROMPT_CHARS) return fail(400, `Örnek metin en çok ${MAX_PROMPT_CHARS} karakter olabilir.`);
    try {
      const explanation = await ctx.gateway.explainRoute(target, prompt, { offline: true });
      const guessed = 'virtual' in explanation && !explanation.congested && !explanation.reason.startsWith('rule:');
      return { status: 200, payload: { explanation, guessed } };
    } catch (e) {
      return fail(400, e.message);
    }
  }

  function edit(body, session, currentSession) {
    const file = ctx.configFile?.();
    if (!file) return fail(409, 'Yapılandırma dosyası yok: takma adlar yalnız okunur.');
    const secrets = collectConfigSecrets(file);
    const answer = (res) => ({ ...res, payload: masked(res.payload, (text) => redactMcpText(text, secrets)) }); // a name or leg of the file may hold a secret
    try {
      const spec = aliasSpec(body);
      const { doc, result, backup } = applyKeyChange(file, (draft) => {
        if (!stillSignedIn(ctx, draft, session, currentSession())) throw new SessionGone();
        const change = applyAliasEdit(draft, settle(draft, spec, secrets));
        if (!change.result.changed) throw new BadRequest('değişiklik yok');
        return change;
      }, { backup: true, signal: () => ctx.reloadKeys() });
      const { name, chain, deleted, allowExplicitOnly, localOnly } = result;
      const audited = audit(file, ctx.now(), deleted ? 'alias.delete' : 'alias.set', { alias: name });
      const live = aliasesLive(ctx.gateway, doc);
      return answer({ status: 200, payload: { ok: true, name, chain, deleted, allowExplicitOnly, localOnly, backup: !!backup, audited, live } });
    } catch (e) {
      if (e instanceof SessionGone) return fail(401, 'login required');
      if (e instanceof AliasConfirmError) return answer(fail(409, e.message, { needsConfirm: true, legs: e.legs }));
      if (e instanceof BadRequest || e instanceof AliasAdminError || e instanceof KeyAdminError) return answer(fail(400, e.message));
      return fail(500, 'Yapılandırma dosyası okunamadı ya da yazılamadı.');
    }
  }

  return {
    bodyLimit: 64 * 1024,
    handles: (route) => route === ALIAS || route === EXPLAIN,
    run: (route, body, session, currentSession) => (route === EXPLAIN ? explain(body) : edit(body, session, currentSession)),
  };
}

export const ROUTES_CSS = `
.legs{margin:0;padding-left:1.8em}.legs li{margin:2px 0}.legs button{padding:1px 8px;margin-left:4px}
.kf label.check{display:flex;gap:6px;align-items:center}textarea{font:inherit;color:inherit;background:var(--card);border:1px solid var(--line);border-radius:6px;padding:6px 12px;width:100%}
.ask{border:1px solid var(--bad);border-radius:8px;padding:4px 12px 12px;margin:10px 0}.ask button{margin-right:8px}`;

/** Inside the shell's IIFE: uses its `el`, `n`, `table`, `main`, `csrf`, `load`, and `lab`, `sourceButton` of the other screens. */
export const ROUTES_JS = `
var routeNotice=null,LEG_STATES={open:'açık',disabled:'kapalı',breaker:'devre açık','load-error':'yüklenemedi','login-refused':'giriş reddedildi','no-credit':'kredi istiyor',missing:'kaynak yok'};
function routePost(path,body){return fetch('/ui/api/routes/'+path,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json','x-csrf-token':csrf},body:JSON.stringify(body)}).then(function(r){return r.json().then(function(j){return{ok:r.ok,json:j}})})}
function routeBadge(parent,cls,text){parent.append(document.createTextNode(' '),el('span','badge'+cls,text))}
function legItem(l){
  var li=el('li','',l.target+' ');
  li.appendChild(el('span',l.state==='open'?'ok':l.state==='disabled'?'mut':'bad',LEG_STATES[l.state]||l.state));
  if(l.paid)routeBadge(li,' paid','ÜCRETLİ');
  if(l.explicitOnly)routeBadge(li,'','explicit-only');
  return li;
}
function legList(legs){var ol=el('ol','legs');legs.forEach(function(l){ol.appendChild(legItem(l))});return ol}
function issueCell(issues){
  if(!issues.length)return{t:'—',cls:'mut'};
  var box=el('div');issues.forEach(function(i){box.appendChild(el('div','bad',i))});return{node:box,cls:'wrap'};
}
function askFirst(slot,lines,label,yes){
  var box=el('div','ask'),ok=sourceButton(label),no=sourceButton('Vazgeç');
  lines.forEach(function(t){box.appendChild(el('p','bad',t))});
  ok.addEventListener('click',function(){slot.replaceChildren();yes()});
  no.addEventListener('click',function(){slot.replaceChildren()});
  box.append(ok,no);slot.replaceChildren(box);ok.focus();
}
function saveAlias(body,slot,button){
  if(button)button.disabled=true;
  slot.replaceChildren();
  routePost('alias',body).then(function(r){
    var j=r.json;
    if(j.needsConfirm)return askFirst(slot,j.legs.map(function(l){return l.reason}),'Onaylıyorum, ekle',function(){saveAlias(Object.assign({},body,{confirm:true}),slot,button)});
    if(!r.ok)throw new Error(j.error);
    routeNotice=j.name+(j.deleted?' silindi':' kaydedildi')+(j.live?'; değişiklik şimdi geçerli.':', ancak çalışan ağ geçidi henüz yükleyemedi.')+(j.audited?'':' İşlem kaydı yazılamadı.');
    if(view==='routes')return load();
  }).catch(function(e){slot.replaceChildren(el('p','bad',e.message||'İstek gönderilemedi.'))}).finally(function(){if(button)button.disabled=false});
}
function aliasForm(d,a,close){
  var form=el('form','kf'),chain=a?a.legs.slice():[],before=a?a.legs.map(function(l){return l.target}).join(' '):'';
  var name=el('input'),add=el('input'),hints=el('datalist'),ol=el('ol','legs'),slot=el('div');
  form.appendChild(el('h2','',a?a.name+' düzenle':'Yeni takma ad'));
  name.required=true;name.autocomplete='off';
  if(!a)form.appendChild(lab('Ad',name));
  function draw(){
    ol.replaceChildren();
    chain.forEach(function(l,i){
      var li=l.state?legItem(l):el('li','',l.target);
      function act(text,label,off,fn){var b=sourceButton(text);b.disabled=off;b.setAttribute('aria-label',l.target+' '+label);b.addEventListener('click',function(){fn();draw()});li.appendChild(b)}
      function move(to){chain.splice(i,1);chain.splice(to,0,l)}
      act('↑','yukarı al',i===0,function(){move(i-1)});
      act('↓','aşağı al',i===chain.length-1,function(){move(i+1)});
      act('Çıkar','çıkar',false,function(){chain.splice(i,1)});
      ol.appendChild(li);
    });
    if(!chain.length)ol.appendChild(el('li','mut','henüz bacak yok'));
  }
  function addLeg(){var v=add.value.trim();if(v)chain.push({target:v});add.value='';draw()}
  form.appendChild(ol);
  hints.id='leg-choices';d.legChoices.forEach(function(c){var o=el('option');o.value=c;hints.appendChild(o)});
  add.setAttribute('list','leg-choices');add.autocomplete='off';add.placeholder='kaynak/model';
  add.addEventListener('keydown',function(ev){if(ev.key==='Enter'){ev.preventDefault();addLeg()}});
  var addButton=sourceButton('Bacak ekle');addButton.addEventListener('click',addLeg);
  form.append(lab('Zincirin sonuna eklenecek bacak',add),hints,addButton);
  function check(text,on){var l=el('label','check'),c=el('input');c.type='checkbox';c.checked=on;l.append(c,document.createTextNode(text));form.appendChild(l);return c}
  var allow=check('explicit-only bacaklara izin ver',!!a&&a.allowExplicitOnly);
  var local=check('yalnız yerel kaynaklar (local-only)',!!a&&a.localOnly);
  var force=check('takılı olmayan kaynağı da kaydet (force)',false);
  var save=sourceButton('Kaydet','submit'),cancel=sourceButton('Kapat'),actions=el('div');
  cancel.addEventListener('click',close);actions.append(save,cancel);form.append(actions,slot);
  form.addEventListener('submit',function(ev){
    ev.preventDefault();addLeg();
    function say(t){slot.replaceChildren(el('p','bad',t))}
    var body={name:a?a.name:name.value.trim()},legs=chain.map(function(l){return l.target});
    if(!a&&d.aliases.some(function(x){return x.name===body.name}))return say(body.name+' zaten var: tablodan Düzenle ile açın.');
    if(!legs.length)return say(a?'Son bacak çıkarılamaz: takma adı kaldırmak için Sil düğmesini kullanın.':'En az bir bacak ekleyin.');
    if(legs.join(' ')!==before)body.legs=legs;
    if(allow.checked!==(!!a&&a.allowExplicitOnly))body[allow.checked?'allowExplicitOnly':'noAllowExplicitOnly']=true;
    if(local.checked!==(!!a&&a.localOnly))body[local.checked?'localOnly':'noLocalOnly']=true;
    if(Object.keys(body).length===1)return say('Değişiklik yok.');
    if(force.checked)body.force=true;
    if(body.noLocalOnly)return askFirst(slot,[body.name+' için local-only kilidi kalkar: istekler bu makinenin dışına çıkabilir.'],'Kilidi kaldır ve kaydet',function(){saveAlias(body,slot,save)});
    saveAlias(body,slot,save);
  });
  draw();
  return form;
}
function aliasTable(d,slot){
  return table(['ad','bacaklar (sırayla)','seçenekler','sorunlar','işlem'],d.aliases.map(function(a){
    var opts=el('span'),acts=el('span');
    if(a.allowExplicitOnly)routeBadge(opts,'','explicit-only izinli');
    if(a.localOnly)routeBadge(opts,'','local-only');
    if(d.canWrite){
      var edit=sourceButton('Düzenle'),del=sourceButton('Sil');
      edit.setAttribute('aria-label',a.name+' düzenle');del.setAttribute('aria-label',a.name+' sil');
      edit.addEventListener('click',function(){slot.replaceChildren(aliasForm(d,a,function(){slot.replaceChildren()}))});
      del.addEventListener('click',function(){askFirst(slot,[a.name+' takma adı ve seçenekleri silinir.'],'Sil',function(){saveAlias({name:a.name,delete:true},slot,del)})});
      acts.append(edit,del);
    }
    return[a.name,{node:legList(a.legs),cls:'wrap'},{node:opts,cls:'wrap'},issueCell(a.issues),{node:acts,cls:'acts'}];
  }));
}
function virtualTable(d){
  return table(['ad','sınıflandırıcı','katmanlar','kurallar (sırayla)','sorunlar'],d.virtualModels.map(function(v){
    var name=el('span','',v.name),tiers=el('div'),rules=el('ol','legs');
    if(v.restartRequired)routeBadge(name,'','dosyada değişti: yeniden başlatınca');
    v.tiers.forEach(function(t){tiers.append(el('div','mut',t.tier),legList(t.legs))});
    v.rules.forEach(function(r){rules.appendChild(el('li','',r.name+' → '+r.label+' ('+r.when.join(', ')+')'))});
    return[{node:name,cls:'wrap'},{t:n(v.classifier),cls:'wrap'},{node:tiers,cls:'wrap'},v.rules.length?{node:rules,cls:'wrap'}:{t:'—',cls:'mut'},issueCell(v.issues)];
  }));
}
function tryForm(d){
  var form=el('form','kf'),target=el('select'),text=el('textarea'),out=el('div');
  d.virtualModels.filter(function(v){return v.live}).concat(d.live?d.aliases:[]).forEach(function(r){var o=el('option','',r.name);o.value=r.name;target.appendChild(o)});
  text.required=true;text.rows=3;text.maxLength=${MAX_PROMPT_CHARS};out.setAttribute('role','status');
  form.append(lab('Sanal model ya da takma ad',target),lab('Örnek metin',text),sourceButton('Dene','submit'),out);
  form.addEventListener('submit',function(ev){
    ev.preventDefault();out.replaceChildren(el('p','mut','Bakılıyor…'));
    routePost('explain',{target:target.value,prompt:text.value}).then(function(r){
      if(!r.ok)throw new Error(r.json.error);
      var e=r.json.explanation,passed=e.skipped.concat((e.quotaSkipped||[]).map(function(q){return q.target+' ('+q.reason+')'}));
      out.replaceChildren(el('p',e.chosen?'ok':'bad','Hedef: '+(e.chosen||'yok, istek reddedilir')));
      if(e.virtual)out.appendChild(el('p','','Katman: '+n(e.tier)+' · gerekçe: '+e.reason));
      if(r.json.guessed)out.appendChild(el('p','bad','Hiçbir kural tutmadı. Sınıflandırıcı bir model olduğu için burada sorulmadı; hedef, varsayılan medium katmanına göredir. Gerçek istek başka bir katmana gidebilir.'));
      if(e.fallbacks.length)out.appendChild(el('p','','Yedekler: '+e.fallbacks.join(' → ')));
      if(passed.length)out.appendChild(el('p','mut','Atlananlar: '+passed.join('; ')));
    }).catch(function(e){out.replaceChildren(el('p','bad',e.message||'İstek gönderilemedi.'))});
  });
  return form;
}
function routesScreen(d){
  main.replaceChildren(el('h2','','Takma adlar'));
  if(d.error){main.appendChild(el('p','bad',d.error));return}
  var notice=el('p','ok',routeNotice||''),slot=el('div');routeNotice=null;
  notice.setAttribute('role','status');main.appendChild(notice);
  main.appendChild(d.live
    ?el('p','mut',d.canWrite?'Takma ad değişiklikleri kaydedilince hemen geçerli olur; yeniden başlatma gerekmez.':'Yapılandırma dosyası yok: takma adlar yalnız okunur.')
    :el('p','bad','Dosyadaki takma adlar çalışan ağ geçidine yüklenemedi: istekler hâlâ eski zincirle gidiyor. Nedeni ağ geçidi günlüğünde.'));
  main.appendChild(d.aliases.length?aliasTable(d,slot):el('p','mut','Takma ad yok.'));
  if(d.canWrite){
    var add=sourceButton('Yeni takma ad');
    add.addEventListener('click',function(){slot.replaceChildren(aliasForm(d,null,function(){slot.replaceChildren()}))});
    main.appendChild(add);
  }
  main.append(slot,el('h2','','Sanal modeller'),el('p','mut','Yalnız okunur. Dosyada yapılan değişiklikleri ağ geçidi yeniden başlayınca okur.'));
  main.appendChild(d.virtualModels.length?virtualTable(d):el('p','mut','Sanal model yok.'));
  main.append(el('h2','','Dene'),el('p','mut','Metnin hangi hedefe gideceğini gösterir. Model çağrılmaz, kullanım günlüğüne satır yazılmaz.'));
  main.appendChild(d.virtualModels.length||d.aliases.length?tryForm(d):el('p','mut','Denenecek yönlendirme yok.'));
}
`;
