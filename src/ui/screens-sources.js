import fs from 'node:fs';
import path from 'node:path';
import { readRaw } from '../config-edit.js';
import { kindOf } from '../gateway.js';
import { authEnabled, parseKeys } from '../keys.js';
import { collectConfigSecrets, redactMcpText } from '../mcp.js';
import {
  extractDeclaredModelIds, handleSourceSetModels, sourceCostBasis, sourceFacts, SourceWriteError, toggleSourceDisabled,
} from '../mcp-write.js';
import { listSpend } from '../spend-admin.js';
import { isPlainObject } from '../tools/model.js';
import { sourcesJson } from './screens-read.js';

const TOGGLE = '/ui/api/sources/toggle';
const MODELS = '/ui/api/sources/models';
const SOURCE_ID = /^[A-Za-z][A-Za-z0-9_-]*$/;

const fail = (status, error) => ({ status, payload: { error } });

function keyReferenceName(value) {
  if (typeof value !== 'string') return null;
  return /^\{env:([A-Za-z_]\w*)\}$/.exec(value)?.[1]
    ?? /^\{(?:json|dotenv):[^{}]+#([A-Za-z_][\w.-]*)\}$/.exec(value)?.[1]
    ?? /^\{exec:\/usr\/bin\/security find-generic-password -s ([\w.-]+) -a [\w.-]+ -w\}$/.exec(value)?.[1]
    ?? null;
}

function environmentName(value) {
  return typeof value === 'string' && /^[A-Za-z_]\w*$/.test(value) ? value : null;
}

export function sourceSettings(ctx) {
  const file = ctx.configFile?.();
  try {
    const cfg = file ? readRaw(file) : ctx.cfg;
    const secretCtx = collectConfigSecrets(file);
    const redact = (text) => redactMcpText(text, secretCtx);
    const caps = listSpend(cfg).filter((cap) => !cap.window);
    const liveRows = new Map(sourcesJson({ cfg: ctx.cfg, gateway: ctx.gateway }).sources.map((row) => [row.id, row]));
    const rows = Object.entries(cfg.adapters || {}).filter(([, entry]) => isPlainObject(entry)).map(([source, entry]) => {
      const id = redact(source);
      const declared = extractDeclaredModelIds(entry.models);
      const models = declared.map(redact);
      const keyRef = keyReferenceName(entry.apiKey ?? entry.key) ?? environmentName(entry.apiKeyEnv);
      const editable = !!file && SOURCE_ID.test(source) && id === source;
      const basis = sourceCostBasis(source, entry, cfg);
      const kind = kindOf(entry);
      const live = liveRows.get(source);
      return {
        id,
        kind,
        enabled: !entry.disabled,
        health: { state: live?.health.state ?? 'unknown', path: live?.health.path ? redact(live.health.path) : null },
        costBasis: basis,
        paid: basis === 'metered' || basis === 'paid',
        models: file ? models : (live?.models ?? declared).map(redact),
        keyRef: keyRef ? redactMcpText(keyRef) : null,
        hasKey: Boolean(entry.apiKey ?? entry.key ?? entry.apiKeyEnv),
        monthlyCap: caps.find((cap) => cap.source === source)?.usd ?? null,
        defaultCap: sourceFacts(source, entry)?.spendCapUsd ?? null,
        canToggle: editable && (!entry.unsafeTools || !entry.disabled),
        canEditModels: editable && kind !== 'cli' && models.every((id, i) => id === declared[i]),
      };
    });
    return { status: 200, payload: { sources: rows, canWrite: !!file } };
  } catch {
    return fail(500, 'Kaynak ayarları okunamadı.');
  }
}

/** Append one line to the panel's audit file; `fields` name what changed. */
export function audit(file, now, kind, fields) {
  try {
    const flags = fs.constants;
    const fd = fs.openSync(path.join(path.dirname(file), 'ui-audit.jsonl'), flags.O_WRONLY | flags.O_APPEND | flags.O_CREAT | flags.O_NOFOLLOW, 0o600);
    try {
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, `${JSON.stringify({ schema: 'arsenal-kayit/1', ts: new Date(now).toISOString(), kind, ...fields })}\n`);
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}

function sourceWriteFailure(code) {
  switch (code) {
    case 'session_gone': return fail(401, 'login required');
    case 'confirm_source': return fail(409, 'Ücretli kaynağı açmak için kaynak adını aynen yazın.');
    case 'unsafe_source': return fail(400, 'Bu kaynak panelden açılamaz.');
    case 'write_failed': return fail(500, 'Yapılandırma dosyası okunamadı ya da yazılamadı.');
    default: return fail(400, 'Kaynak veya model listesi geçersiz.');
  }
}

/** Whether `session` is the live one and its key still an enabled admin key of `draft`: asked again under the write lock. */
export function stillSignedIn(ctx, draft, session, active) {
  const { entry } = session;
  return active?.token === session.token && authEnabled(draft)
    && parseKeys(draft.auth?.keys).entries.some((key) =>
      key.key === entry.key && key.keyHash === entry.keyHash && key.admin && !key.disabled && !ctx.isExpired(key.expires, ctx.now()));
}

/** Whether a name typed in the panel may be written: no secret reference, no configured secret, nothing shaped like a key at its start or after a separator. */
export function safeId(text, secretCtx) {
  return typeof text === 'string' && redactMcpText(text, secretCtx) === text && !/[{}]/.test(text)
    && !/(?:^|[^A-Za-z0-9])(?:ks_|sk[-_]|gsk_|gh[pousr]_|xai-|AIza)/i.test(text);
}

export function createSourceWriter(ctx) {
  return {
    handles: (route) => route === TOGGLE || route === MODELS,
    async run(route, body, session, currentSession) {
      const configFile = ctx.configFile?.();
      if (!configFile) return fail(409, 'Yapılandırma dosyası yok: kaynaklar yalnız okunur.');
      const { source, enabled, confirmSource, models } = body;
      if (typeof source !== 'string' || !SOURCE_ID.test(source)) return sourceWriteFailure();
      if (route === TOGGLE && typeof enabled !== 'boolean') return sourceWriteFailure();
      const secretCtx = collectConfigSecrets(configFile);
      const safe = (text) => typeof text === 'string' && redactMcpText(text, secretCtx) === text;
      if (!safe(source) || (route === MODELS && (!Array.isArray(models) || !models.every((id) => safeId(id, secretCtx))))) {
        return sourceWriteFailure();
      }

      const writeCtx = {
        configFile,
        authorizeSourceWrite(draft) {
          if (!stillSignedIn(ctx, draft, session, currentSession())) throw new SourceWriteError('session_gone', 'login required');
        },
      };
      const result = route === MODELS
        ? await handleSourceSetModels({ source, models }, writeCtx)
        : await toggleSourceDisabled({ source, confirmSource }, writeCtx, !enabled);
      if (result.isError) return sourceWriteFailure(result.structuredContent.code);
      const { changed } = result;
      const kind = route === MODELS ? 'source.models' : enabled ? 'source.enable' : 'source.disable';
      const audited = !changed || audit(configFile, ctx.now(), kind, { adapter: source });
      return { status: 200, payload: { ok: true, changed, audited, reloadRequired: changed } };
    },
  };
}

export const SOURCES_JS = `
var sourceNotice=null;
function sourceButton(label,type){var button=el('button','',label);button.type=type||'button';return button}
function postSource(control,notice,action,body){
  var inputs=Array.from(control.querySelectorAll('button,input')).filter(function(e){return !e.disabled});
  inputs.forEach(function(e){e.disabled=true});
  notice.textContent='';
  kpost('/ui/api/sources/'+action,body).then(function(result){
    sourceNotice=!result.changed?'Değişiklik yok.':result.audited?'Kaydedildi.':'Kaydedildi, ancak işlem kaydı yazılamadı.';
    if(view==='sources')return load();
  }).catch(function(e){notice.className='bad';notice.textContent=e.message}).finally(function(){
    inputs.forEach(function(e){e.disabled=false});
  });
}
function confirmSourceForm(slot,s,save){
  var form=el('form','kf'),input=el('input'),submit=sourceButton('Ücretli kaynağı aç','submit'),cancel=sourceButton('Vazgeç');
  var cap=s.monthlyCap!==null?'Aylık tavan: '+s.monthlyCap+' USD.'
    :'Aylık tavan ayarlanmamış.'+(s.defaultCap!==null?' Profil varsayılanı: '+s.defaultCap+' USD.':'');
  form.appendChild(el('p','bad','Bu kaynak ücretlidir. '+cap));
  input.required=true;input.autocomplete='off';
  form.appendChild(lab('Onay için kaynak adını yazın: '+s.id,input));
  var actions=el('div');actions.append(submit,cancel);form.appendChild(actions);
  submit.disabled=true;
  input.addEventListener('input',function(){submit.disabled=input.value!==s.id});
  cancel.addEventListener('click',function(){slot.replaceChildren()});
  form.addEventListener('submit',function(e){e.preventDefault();if(input.value===s.id)save(input.value)});
  slot.replaceChildren(form);input.focus();
}
function sourceActions(s,notice){
  var control=el('div'),slot=el('div'),toggle=sourceButton(s.enabled?'Kapat':'Aç');
  var body={source:s.id,enabled:!s.enabled};
  toggle.setAttribute('aria-label',s.id+' '+toggle.textContent);
  toggle.disabled=!s.canToggle;
  toggle.addEventListener('click',function(){
    if(!s.enabled&&s.paid)confirmSourceForm(slot,s,function(name){
      postSource(control,notice,'toggle',{source:s.id,enabled:true,confirmSource:name});
    });
    else postSource(control,notice,'toggle',body);
  });
  control.append(toggle,slot);return control;
}
function sourceModels(s,notice){
  if(!s.canEditModels)return {t:s.models.join(', ')||'—',cls:'wrap'};
  var form=el('form','kf'),input=el('input');
  input.value=s.models.join(', ');input.autocomplete='off';input.spellcheck=false;
  form.append(lab(s.id+' modelleri (virgülle ayırın)',input),sourceButton('Modelleri kaydet','submit'));
  form.addEventListener('submit',function(e){
    e.preventDefault();
    postSource(form,notice,'models',{source:s.id,models:input.value.split(',').map(function(id){return id.trim()}).filter(Boolean)});
  });
  return {node:form,cls:'wrap'};
}
function sourcesView(d){
  main.replaceChildren(el('h2','','Kaynaklar'));
  if(d.error){main.appendChild(el('p','bad',d.error));return}
  var notice=el('p','mut',sourceNotice||'');sourceNotice=null;
  notice.setAttribute('role','status');main.appendChild(notice);
  main.appendChild(el('p','mut',d.canWrite
    ? 'Kayıtlı ayarlar gösterilir. Değişikliklerin uygulanması için ağ geçidini yeniden başlatmanız gerekebilir.'
    : 'Yapılandırma dosyası yok: kaynaklar yalnız okunur.'));
  var rows=d.sources.map(function(s){
    var name=el('span','',s.id);
    if(s.paid)name.append(document.createTextNode(' '),el('span','badge paid','ÜCRETLİ'));
    var health=({'login-refused':'giriş reddedildi, yeniden giriş gerekli','no-credit':'kredi ya da ödeme istiyor'}[s.health.state]||s.health.state)+(s.health.path?' ('+s.health.path+')':'');
    return [{node:name},s.kind,{t:s.enabled?'açık':'kapalı',cls:s.enabled?'ok':'mut'},health,
      sourceModels(s,notice),s.costBasis,s.keyRef||(s.hasKey?'var, adı yok':null),{node:sourceActions(s,notice),cls:'acts'}];
  });
  main.appendChild(rows.length?table(['kaynak','tür','kayıtlı durum','canlı sağlık','modeller','costBasis','anahtar referansı','işlem'],rows)
    :el('p','mut','Kaynak yok.'));
}
`;
