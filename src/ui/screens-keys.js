// The panel's key screen: the list as JSON (never a key value, never a hash) and the four writes
// (add, scope, disable, revoke). Every write goes through src/key-admin.js's applyKeyChange:
// backup, atomic write, live reload. A new key's value leaves this file once, in the answer to
// the POST that made it; nothing here logs, stores or lists it.
import fs from 'node:fs';
import path from 'node:path';
import { applyKeyChange, addKey, findKey, revokeKey, scopeKey, setDisabled, KeyAdminError } from '../key-admin.js';
import { isKeyExpired, parseKeys } from '../keys.js';

export const KEY_BODY_LIMIT = 16 * 1024;
const AUDIT_FILE = 'ui-audit.jsonl';
const FP_RE = /^[0-9a-f]{8}$/;
const MAX_PATTERNS = 50;

class BadRequest extends Error {}
class SessionGone extends Error {}

const patternTexts = (list) => (Array.isArray(list) ? list.map((p) => p.text) : []);

/** `{ keys: [...], choices: { adapters, aliases }, canWrite }`: what the screen shows, without any key value or hash. */
export function keysJson({ cfg, keys, isExpired = isKeyExpired, now, quotaToday, selfFp, canWrite }) {
  const t = now();
  return {
    canWrite,
    choices: { adapters: Object.keys(cfg?.adapters || {}), aliases: Object.keys(cfg?.aliases || {}) },
    keys: (keys || []).map((e) => {
      const today = quotaToday ? quotaToday(e.fp) : { requests: 0, refused: 0 };
      return {
        fp: e.fp,
        label: e.label,
        allow: e.scope && e.scope.allow ? patternTexts(e.scope.allow) : null,
        deny: e.scope ? patternTexts(e.scope.deny) : [],
        invalid: e.scope && e.scope.invalid ? String(e.scope.invalid) : null,
        perDay: e.perDay,
        tokensPerDay: e.tokensPerDay,
        perMinute: e.perMinute,
        expires: e.expires,
        disabled: !!e.disabled,
        expired: isExpired(e.expires, t),
        admin: !!e.admin,
        hashed: !!e.hashed,
        self: e.fp === selfFp,
        today: { requests: today.requests || 0, refused: today.refused || 0 },
      };
    }),
  };
}

const own = (o, k) => Object.hasOwn(o, k);

function patterns(v, field) {
  if (v === null) return null;
  if (!Array.isArray(v) || v.length > MAX_PATTERNS || v.some((x) => typeof x !== 'string' || !x || x.length > 100)) {
    throw new BadRequest(`${field}: desen listesi bekleniyor`);
  }
  return v.length ? v : null;
}

function limit(v, field) {
  if (v === null || v === undefined || v === '') return null;
  if (!Number.isInteger(v) || v < 0 || v > 1e12) throw new BadRequest(`${field}: sıfır ya da pozitif tam sayı bekleniyor`);
  return v;
}

function expiry(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v !== 'string' || v.length > 40) throw new BadRequest('expires: tarih bekleniyor (2027-01-31)');
  return v;
}

function fpOf(body) {
  const fp = typeof body.fp === 'string' ? body.fp.replace(/^fp:/, '').toLowerCase() : '';
  if (!FP_RE.test(fp)) throw new BadRequest('fp: 8 onaltılık hane bekleniyor');
  return fp;
}

/**
 * The write side. `ctx`: `{ configFile(), reloadKeys(), now() }`. `run(route, body, session)` answers
 * `{ status, payload }`; `handles(route)` says whether a route is one of ours.
 */
export function createKeyWriter(ctx) {
  const ROUTES = new Set(['/ui/api/keys', '/ui/api/keys/scope', '/ui/api/keys/disable', '/ui/api/keys/revoke']);

  const activeAdmins = (doc) => parseKeys(doc.auth?.keys).entries.filter((e) => e.admin && !e.disabled && !isKeyExpired(e.expires, ctx.now()));

  /** The acting admin key must still be active on the document the change is applied to. */
  function requireActiveSelf(doc, selfFp) {
    if (!activeAdmins(doc).some((e) => e.fp === selfFp)) throw new SessionGone('session key is no longer an active admin key');
  }

  /** A panel session never takes its own key away, and the last working admin key stays. */
  function guardAdmin(doc, fp, selfFp, what) {
    const target = parseKeys(doc.auth?.keys).entries.find((e) => e.fp === fp);
    if (fp === selfFp) throw new KeyAdminError(`bu oturumun kendi anahtarı ${what}`);
    if (target?.admin) {
      const live = activeAdmins(doc);
      // From the panel this branch is defence in depth, not a reachable last-admin check:
      // requireActiveSelf (above) has already refused a request whose own key is not an active
      // admin, so the actor is another active admin and the target cannot be the only one. Kept
      // so a future caller that applies a change without a session still cannot drop the last
      // admin (FAB-3958).
      if (live.length === 1 && live[0].fp === fp) throw new KeyAdminError(`son etkin yönetici anahtarı ${what}`);
    }
  }

  function audit(file, kind, fp) {
    try {
      const line = JSON.stringify({ schema: 'arsenal-kayit/1', ts: new Date(ctx.now()).toISOString(), kind, fp });
      const C = fs.constants;
      const fd = fs.openSync(path.join(path.dirname(file), AUDIT_FILE), C.O_WRONLY | C.O_APPEND | C.O_CREAT | C.O_NOFOLLOW, 0o600);
      try {
        fs.fchmodSync(fd, 0o600);
        fs.writeSync(fd, `${line}\n`);
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch {
      return false;
    }
  }

  function scopeChanges(body) {
    const c = {};
    for (const f of ['allow', 'deny']) {
      if (!own(body, f)) continue;
      const v = patterns(body[f], f);
      if (v) c[f] = v;
      else c[f === 'allow' ? 'noAllow' : 'noDeny'] = true;
    }
    for (const [f, off] of [['perDay', 'noPerDay'], ['tokensPerDay', 'noTokensPerDay'], ['perMinute', 'noPerMinute']]) {
      if (!own(body, f)) continue;
      const v = limit(body[f], f);
      if (v === null) c[off] = true;
      else c[f] = v;
    }
    if (own(body, 'expires')) {
      const v = expiry(body.expires);
      if (v === null) c.noExpires = true;
      else c.expires = v;
    }
    return c;
  }

  function plan(route, body, selfFp) {
    if (route === '/ui/api/keys') {
      if (typeof body.label !== 'string' || !body.label) throw new BadRequest('label: etiket gerekli');
      const opts = { hash: true, label: body.label };
      const allow = own(body, 'allow') ? patterns(body.allow, 'allow') : null;
      const deny = own(body, 'deny') ? patterns(body.deny, 'deny') : null;
      if (allow) opts.allow = allow;
      if (deny) opts.deny = deny;
      for (const f of ['perDay', 'tokensPerDay', 'perMinute']) {
        const v = own(body, f) ? limit(body[f], f) : null;
        if (v !== null) opts[f] = v;
      }
      const exp = own(body, 'expires') ? expiry(body.expires) : null;
      if (exp) opts.expires = exp;
      return { kind: 'key.add', fn: (doc) => addKey(doc, opts) };
    }
    const fp = fpOf(body);
    if (route === '/ui/api/keys/scope') {
      const changes = scopeChanges(body);
      return {
        kind: 'key.scope',
        fp,
        fn: (doc) => {
          findKey(doc, fp);
          if (changes.expires && isKeyExpired(changes.expires, ctx.now())) guardAdmin(doc, fp, selfFp, 'süresi geçmişe alınamaz');
          return scopeKey(doc, fp, changes);
        },
      };
    }
    if (route === '/ui/api/keys/disable') {
      if (typeof body.disabled !== 'boolean') throw new BadRequest('disabled: true ya da false bekleniyor');
      return {
        kind: 'key.scope',
        fp,
        fn: (doc) => {
          findKey(doc, fp);
          if (body.disabled) guardAdmin(doc, fp, selfFp, 'kapatılamaz');
          return setDisabled(doc, fp, body.disabled);
        },
      };
    }
    const confirmFp = typeof body.confirmFp === 'string' ? body.confirmFp.replace(/^fp:/, '').toLowerCase() : '';
    if (body.confirm !== true || confirmFp !== fp) throw new BadRequest('iptal için onay kutusu ve parmak izinin yeniden yazılması gerekir');
    return {
      kind: 'key.revoke',
      fp,
      fn: (doc) => {
        findKey(doc, fp);
        guardAdmin(doc, fp, selfFp, 'iptal edilemez');
        return revokeKey(doc, fp);
      },
    };
  }

  return {
    handles: (route) => ROUTES.has(route),
    run(route, body, session) {
      const file = ctx.configFile?.();
      if (!file) return { status: 409, payload: { error: 'yapılandırma dosyası yok: panel anahtarları yazamaz' } };
      try {
        const selfFp = session.entry.fp;
        const p = plan(route, body, selfFp);
        const r = applyKeyChange(file, (doc) => { requireActiveSelf(doc, selfFp); return p.fn(doc); }, { backup: true, signal: () => ctx.reloadKeys() });
        const fp = p.fp || r.result.fp;
        const audited = audit(file, p.kind, fp);
        const payload = { ok: true, fp, reloaded: r.signalled, audited, warnings: r.warnings.map((w) => w.message) };
        if (p.kind === 'key.add') Object.assign(payload, { label: body.label, secret: r.result.secret, describe: r.result.describe });
        if (p.kind === 'key.revoke') payload.removed = r.result.removed.length;
        return { status: 200, payload };
      } catch (e) {
        if (e instanceof SessionGone) return { status: 401, payload: { error: 'login required' } };
        if (e instanceof BadRequest || e instanceof KeyAdminError) return { status: 400, payload: { error: e.message } };
        return { status: 500, payload: { error: 'yapılandırma dosyası okunamadı ya da yazılamadı' } };
      }
    },
  };
}

export const KEYS_CSS = `
.kf{display:grid;gap:8px;max-width:46em;margin:10px 0}.kf label{display:grid;gap:2px;color:var(--mut)}.kf fieldset{border:1px solid var(--line);border-radius:6px;display:flex;flex-wrap:wrap;gap:4px 14px}
.kf fieldset label{display:flex;gap:6px;align-items:center;color:var(--fg)}.kf input[type=checkbox]{width:auto}.kf legend{color:var(--mut)}
.secret{border:2px solid var(--acc);border-radius:8px;padding:10px 12px;margin:10px 0}.secret code{display:block;word-break:break-all;font-size:15px;margin:6px 0}
td.acts{white-space:normal}td.acts button{margin:0 4px 4px 0}.badge.off{color:var(--bad);border-color:var(--bad)}@media (max-width:480px){.kf input{width:100%}}`;

/** Inside the shell's IIFE: uses its `el`, `table`, `main`, `csrf`, `load`. Text goes in with textContent only. */
export const KEYS_JS = `
var fresh=null,kmsg=null;
function kpost(p,b){return fetch(p,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json','x-csrf-token':csrf},body:JSON.stringify(b)}).then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||('HTTP '+r.status));return j})})}
function kdone(p,b,ok){kpost(p,b).then(function(j){fresh=j.secret?{fp:j.fp,value:j.secret}:null;kmsg={ok:true,t:ok+(j.reloaded===false?' (canlı yükleme olmadı)':'')};load()}).catch(function(e){kmsg={ok:false,t:e.message};load()})}
function lab(t,inp){var l=el('label','',t);l.appendChild(inp);return l}
function num(v){var i=el('input');i.type='number';i.min='0';i.step='1';if(v!=null)i.value=v;return i}
function checks(name,opts,on){var f=el('fieldset');f.appendChild(el('legend','',name));var boxes=[];opts.forEach(function(o){var l=el('label'),c=el('input');c.type='checkbox';c.checked=on.indexOf(o)>=0;boxes.push([o,c]);l.appendChild(c);l.appendChild(document.createTextNode(o));f.appendChild(l)});f.get=function(){return boxes.filter(function(b){return b[1].checked}).map(function(b){return b[0]})};return f}
function kform(d,row){var f=el('form','kf'),cl=row?row.fp:null;
var lb=el('input');lb.maxLength=32;lb.required=true;if(!row)f.appendChild(lab('Etiket',lb));
function opts(cur){var a=d.choices.adapters.concat(d.choices.aliases);(cur||[]).forEach(function(x){if(a.indexOf(x)<0)a.push(x)});return a}
var al=checks('İzinli (boşsa hepsi)',opts(row&&row.allow),row&&row.allow||[]),dn=checks('Yasaklı',opts(row&&row.deny),row&&row.deny||[]);
f.appendChild(al);f.appendChild(dn);
var pd=num(row&&row.perDay),td=num(row&&row.tokensPerDay),pm=num(row&&row.perMinute),ex=el('input');ex.type='date';if(row&&row.expires)ex.value=row.expires.slice(0,10);
f.appendChild(lab('Günlük istek (perDay)',pd));f.appendChild(lab('Günlük token (tokensPerDay)',td));f.appendChild(lab('Dakikalık istek (perMinute)',pm));f.appendChild(lab('Bitiş tarihi',ex));
var sb=el('button','',row?'Kaydet':'Oluştur');sb.type='submit';f.appendChild(sb);
f.addEventListener('submit',function(ev){ev.preventDefault();
function v(i){return i.value===''?null:Number(i.value)}
var b={allow:al.get(),deny:dn.get(),perDay:v(pd),tokensPerDay:v(td),perMinute:v(pm),expires:ex.value||null};
if(row){b.fp=row.fp;kdone('/ui/api/keys/scope',b,'fp:'+row.fp+' kaydedildi')}else{b.label=lb.value;kdone('/ui/api/keys',b,'anahtar oluşturuldu')}});
return f}
function krevoke(row){var f=el('form','kf');f.appendChild(el('p','bad','fp:'+row.fp+(row.label?' ('+row.label+')':'')+' kalıcı olarak iptal edilir.'));
var c=el('input');c.type='checkbox';var l=el('label');l.style.display='flex';l.appendChild(c);l.appendChild(document.createTextNode('Bu anahtarı iptal etmek istiyorum'));f.appendChild(l);
var t=el('input');t.autocomplete='off';t.placeholder='fp:'+row.fp;f.appendChild(lab('Onay için parmak izini yeniden yazın',t));
var s=el('button','','İptal et');s.type='submit';f.appendChild(s);
f.addEventListener('submit',function(ev){ev.preventDefault();kdone('/ui/api/keys/revoke',{fp:row.fp,confirm:c.checked,confirmFp:t.value},'fp:'+row.fp+' iptal edildi')});return f}
function keysView(d){main.replaceChildren();main.appendChild(el('h2','','Anahtarlar'));
if(kmsg){main.appendChild(el('p',kmsg.ok?'ok':'bad',kmsg.t));kmsg=null}
if(fresh){var b=el('div','secret');b.appendChild(el('b','','Yeni anahtar fp:'+fresh.fp));var code=el('code','',fresh.value);b.appendChild(code);b.appendChild(el('p','bad','Bu değer bir daha gösterilmeyecek.'));
var cp=el('button','','Kopyala');cp.type='button';cp.addEventListener('click',function(){if(navigator.clipboard)navigator.clipboard.writeText(code.textContent).then(function(){cp.textContent='Kopyalandı'})});b.appendChild(cp);main.appendChild(b);fresh=null}
var rows=d.keys.map(function(k){var nm=el('span','',k.label||'—');if(k.admin){nm.appendChild(document.createTextNode(' '));nm.appendChild(el('span','badge','yönetici'))}
var st=el('span');if(k.disabled)st.appendChild(el('span','badge off','kapalı'));if(k.expired){st.appendChild(document.createTextNode(' '));st.appendChild(el('span','badge off','süresi dolmuş'))}if(!k.disabled&&!k.expired)st.appendChild(el('span','ok','açık'));
var sc=k.invalid?'GEÇERSİZ: '+k.invalid:((k.allow?'izin: '+(k.allow.join(', ')||'(hiçbiri)'):'sınırsız')+(k.deny.length?' · yasak: '+k.deny.join(', '):''));
var ac=el('span'),eb=el('button','','Düzenle'),db=el('button','',k.disabled?'Aç':'Kapat'),rb=el('button','','İptal');
eb.type=db.type=rb.type='button';
eb.addEventListener('click',function(){slot.replaceChildren(el('h2','','fp:'+k.fp+' düzenle'),kform(d,k))});
db.addEventListener('click',function(){kdone('/ui/api/keys/disable',{fp:k.fp,disabled:!k.disabled},'fp:'+k.fp+(k.disabled?' açıldı':' kapatıldı'))});
rb.addEventListener('click',function(){slot.replaceChildren(krevoke(k))});
ac.appendChild(eb);if(!k.self){ac.appendChild(db);ac.appendChild(rb)}
return['fp:'+k.fp,{node:nm},{node:st},{t:sc,cls:'wrap'},k.perDay,k.tokensPerDay,k.perMinute,k.expires?k.expires.slice(0,10):'—',k.today.requests+(k.today.refused?' ('+k.today.refused+' red)':''),{node:ac,cls:'acts'}]});
main.appendChild(rows.length?table(['parmak izi','etiket','durum','kapsam','perDay','tokensPerDay','perMinute','bitiş','bugün',''],rows):el('p','mut','Anahtar yok.'));
var slot=el('div');main.appendChild(slot);
if(d.canWrite){main.appendChild(el('h2','','Yeni anahtar'));main.appendChild(kform(d,null))}else main.appendChild(el('p','mut','Yapılandırma dosyası yok: anahtarlar yalnız okunur.'))}
`;
