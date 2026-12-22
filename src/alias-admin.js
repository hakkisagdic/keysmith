// Alias chain administration as pure functions over a configuration document. `keysmith alias`
// and the management panel both call these, so there is one rule set. Nothing here prints, reads
// or writes a file: `applyAliasEdit` returns a copy of the document, and the caller saves it.
//
// A leg must name an attached adapter (`force` saves one that is not attached yet). Tool-capable
// adapters are never allowed in aliases; explicit-only adapters need the alias's explicit opt-in
// (`--allow-explicit-only`, or `confirm: true` from the panel, which asks for paid ones too).
import { autoApproveFlag } from './cli-adapter.js';
import { aliasAllowsExplicitOnly, aliasLegs, isLocalOnlyAlias } from './config.js';
import { checkLocalOnlyLeg, kindOf, own } from './gateway.js';
import { sourceCostBasis } from './mcp-write.js';
import { isPlainObject } from './tools/model.js';

const FORBIDDEN_FIELDS = new Set(['__proto__', 'prototype', 'constructor']);

const ALIAS_EDITS = ['prepend', 'append', 'drop'];

/** A config secret reference anywhere in a text. */
export const SECRET_REF = /\{\s*(?:env|exec|file|json|dotenv)\s*:/i;

export class AliasAdminError extends Error {
  constructor(message, code = 1) {
    super(message);
    this.name = 'AliasAdminError';
    this.code = code;
  }
}

/**
 * A panel edit that adds paid or explicit-only legs without `confirm: true`; `legs` names each one,
 * with everything the consent covers in its `reason`. `message` is the first leg's refusal as the CLI prints it.
 */
export class AliasConfirmError extends AliasAdminError {
  constructor(legs, message = legs[0].reason) {
    super(message);
    this.name = 'AliasConfirmError';
    this.legs = legs;
  }
}

const fail = (msg, code = 1) => {
  throw new AliasAdminError(msg, code);
};

/** The adapter part of an alias leg: everything before the first slash. */
export function legAdapter(leg) {
  const s = String(leg);
  const i = s.indexOf('/');
  return i < 0 ? s : s.slice(0, i);
}

/** Whether source `id` spends money per request, by the rule the panel's source list uses. */
export function isPaidSource(doc, id) {
  const entry = own(doc?.adapters, id) ? doc.adapters[id] : null;
  return isPlainObject(entry) && ['metered', 'paid'].includes(sourceCostBasis(id, entry, doc));
}

function checkName(doc, name) {
  if (typeof name !== 'string' || !name) fail('an alias needs a name');
  if (name.includes('/') || /\s/.test(name)) fail(`alias names cannot contain "/" or spaces: "${name}"`);
  if (FORBIDDEN_FIELDS.has(name)) fail(`"${name}" cannot be an alias name`);
  if (own(doc.adapters, name)) fail(`"${name}" is an adapter: an alias with that name would hide it`);
}

function checkOptionConflicts(spec) {
  if (spec.allowExplicitOnly && spec.noAllowExplicitOnly) fail('choose one of --allow-explicit-only or --no-allow-explicit-only');
  if (spec.allowExplicitOnly !== undefined && spec.allowExplicitOnly !== true) fail('--allow-explicit-only takes no value');
  if (spec.noAllowExplicitOnly !== undefined && spec.noAllowExplicitOnly !== true) fail('--no-allow-explicit-only takes no value');
  if (spec.localOnly && spec.noLocalOnly) fail('choose one of --local-only or --no-local-only');
  if (spec.localOnly !== undefined && spec.localOnly !== true) fail('--local-only takes no value');
  if (spec.noLocalOnly !== undefined && spec.noLocalOnly !== true) fail('--no-local-only takes no value');
}

/** Why an explicit-only adapter is refused as a leg without the alias's opt-in. */
function explicitOnlyMessage(id) {
  return `adapter "${id}" is explicit-only — it answers requests that name it, never an alias. Pass --allow-explicit-only on the alias (or \`keysmith set ${id} explicitOnly false\`) first if you mean it`;
}

/** One leg's rules, with the text `keysmith alias` prints on a refusal. */
function checkLeg(doc, leg, { allowExplicitOnly = false, localOnly = false, force = false } = {}) {
  if (typeof leg !== 'string' || !leg.trim() || /\s/.test(leg)) {
    fail(`not a leg: "${leg}" — adapter/model, e.g. agy/gemini-4-argon-high`);
  }
  const id = legAdapter(leg);
  if (own(doc.aliases, leg)) fail(`${leg} is an alias: aliases cannot nest — name the adapter/model directly`);
  if (localOnly) {
    const chk = checkLocalOnlyLeg(doc, leg);
    if (!chk.ok) fail(`${leg}: ${chk.reason}`, 3);
  }
  const entry = own(doc.adapters, id) ? doc.adapters[id] : null;
  if (!entry || typeof entry !== 'object') {
    if (!force) fail(`no adapter named "${id}" — keysmith add ${id} first (or --force to save the leg anyway)`);
    return;
  }
  if (kindOf(entry) === 'decision') {
    fail(`${leg}: adapter "${id}" is a decision adapter (${id} serves decisions, not chat completions; use /v1/decisions or /v1/systemone)`);
  }
  // `force` never lets these in: a tool-capable agent in a route the gateway picks legs from
  // on its own is exactly what the marks exist to prevent.
  const approving = autoApproveFlag(entry);
  if (entry.unsafeTools || approving) {
    fail(`${leg}: adapter "${id}" can run commands and edit files (${entry.unsafeTools ? 'unsafeTools' : `its argv passes ${approving}`}), so keysmith keeps it out of every alias`);
  }
  if (entry.explicitOnly && !allowExplicitOnly) {
    fail(`${leg}: ${explicitOnlyMessage(id)}`);
  }
}

/**
 * The panel's consent rule: a leg being added that is paid, or explicit-only and not yet allowed
 * on this alias, needs `confirm: true`. A leg no consent could make valid gets its refusal first.
 * Returns the allowExplicitOnly flag the edit runs under.
 */
function confirmGate(doc, introduced, flags, spec) {
  if (spec.fromPanel !== true) return flags.allowExplicitOnly;
  const asking = [];
  let message;
  for (const leg of introduced) {
    checkLeg(doc, leg, { ...flags, allowExplicitOnly: true });
    const id = legAdapter(leg);
    const explicitOnly = !flags.allowExplicitOnly && own(doc.adapters, id) && !!doc.adapters[id]?.explicitOnly;
    const paid = isPaidSource(doc, id);
    if (!explicitOnly && !paid) continue;
    const reasons = [];
    if (explicitOnly) reasons.push(explicitOnlyMessage(id));
    if (paid) reasons.push(`adapter "${id}" is a paid source — a request to this alias can spend money on it`);
    message ??= `${leg}: ${reasons[0]}`;
    asking.push({ target: leg, explicitOnly, paid, reason: `${leg}: ${reasons.join('. Also: ')}` });
  }
  if (asking.length && spec.confirm !== true) throw new AliasConfirmError(asking, message);
  if (!asking.some((l) => l.explicitOnly)) return flags.allowExplicitOnly;
  if (spec.noAllowExplicitOnly) fail('confirm cannot be combined with --no-allow-explicit-only: a leg being added is explicit-only');
  return true;
}

/** Copy of the document with `aliases` guaranteed to be an object; the input is never mutated. */
function working(doc) {
  const next = structuredClone(doc ?? {});
  next.aliases = next.aliases && typeof next.aliases === 'object' ? next.aliases : {};
  return next;
}

function setPolicy(doc, name, { allowExplicitOnly, localOnly }) {
  if (allowExplicitOnly || localOnly) {
    doc.aliasPolicy = doc.aliasPolicy || {};
    const policy = own(doc.aliasPolicy, name) ? { ...doc.aliasPolicy[name] } : {};
    if (allowExplicitOnly) policy.allowExplicitOnly = true;
    else delete policy.allowExplicitOnly;
    if (localOnly) policy.localOnly = true;
    else delete policy.localOnly;
    doc.aliasPolicy[name] = policy;
    return;
  }
  if (doc.aliasPolicy && own(doc.aliasPolicy, name)) {
    delete doc.aliasPolicy[name].allowExplicitOnly;
    delete doc.aliasPolicy[name].localOnly;
    if (!Object.keys(doc.aliasPolicy[name]).length) delete doc.aliasPolicy[name];
    if (!Object.keys(doc.aliasPolicy).length) delete doc.aliasPolicy;
  }
}

/**
 * Set, extend, reorder or delete one alias on `doc`.
 *
 * `spec`: `{ name, legs?, prepend?, append?, drop?, delete?, allowExplicitOnly?, noAllowExplicitOnly?,
 * localOnly?, noLocalOnly?, force?, fromPanel?, confirm? }`.
 * Returns `{ doc, result: { name, chain, deleted, changed, allowExplicitOnly, localOnly }, warnings: [] }`.
 * Throws AliasAdminError (with the CLI's exit `code`), or AliasConfirmError for a panel edit that
 * adds a paid or explicit-only leg without `confirm: true`.
 */
export function applyAliasEdit(doc, spec = {}) {
  const name = spec.name;
  const next = working(doc);
  checkName(next, name);
  checkOptionConflicts(spec);

  const exists = own(next.aliases, name);
  const current = exists ? aliasLegs(next, name) : [];

  if (spec.delete) {
    if (!exists) fail(`no alias named "${name}"`);
    delete next.aliases[name];
    if (next.aliasPolicy && own(next.aliasPolicy, name)) {
      delete next.aliasPolicy[name];
      if (!Object.keys(next.aliasPolicy).length) delete next.aliasPolicy;
    }
    return { doc: next, result: { name, chain: [], deleted: true, changed: true, allowExplicitOnly: false, localOnly: false }, warnings: [] };
  }

  // Nothing expands a secret reference in an alias today; the panel refuses one so that nothing ever
  // can. The text is not repeated, and a leg that is already in the file can still be dropped.
  if (spec.fromPanel && [name, spec.legs, spec.prepend, spec.append].flat().some((v) => SECRET_REF.test(String(v ?? '')))) {
    fail('an alias name or leg cannot hold a secret reference ({env:…}, {exec:…}, {file:…}, {json:…}, {dotenv:…})');
  }

  // The gateway refuses to start on such a pair, so the panel never saves one.
  if (spec.fromPanel && own(next.virtualModels, name)) fail(`"${name}" is a virtual model: an alias cannot have its name`);

  let allowExplicit = spec.noAllowExplicitOnly ? false : spec.allowExplicitOnly ? true : aliasAllowsExplicitOnly(next, name);
  const localOnly = spec.noLocalOnly ? false : spec.localOnly ? true : isLocalOnlyAlias(next, name);
  const legFlags = { allowExplicitOnly: allowExplicit, localOnly, force: spec.force };
  const edits = ALIAS_EDITS.filter((k) => spec[k] !== undefined);
  const legs = Array.isArray(spec.legs) ? spec.legs : [];
  if (edits.length > 1 || (edits.length && legs.length)) {
    fail('one change at a time: legs to set the chain, or one of --prepend / --append / --drop');
  }

  const added = (l) => !current.includes(l);
  let chain;
  if (edits.length) {
    const op = edits[0];
    const leg = spec[op];
    if (typeof leg !== 'string' || !leg) fail(`--${op} takes a leg: adapter/model`);
    if (op === 'drop' && !current.includes(leg)) fail(`alias "${name}" has no leg ${leg}`);
    const rest = current.filter((l) => l !== leg);
    chain = op === 'prepend' ? [leg, ...rest] : op === 'append' ? [...rest, leg] : rest;
    if (!chain.length) fail(`that would leave alias "${name}" with no legs — keysmith alias ${name} --delete removes it`);
    allowExplicit = confirmGate(next, chain.filter(added), legFlags, spec);
    // A restriction named with the edit holds for the legs that stay too. Without one only the leg
    // being put in is checked, so a chain with a dead leg can still be edited.
    const checked = spec.localOnly || spec.noAllowExplicitOnly ? chain : op === 'drop' ? [] : [leg];
    for (const l of checked) checkLeg(next, l, { ...legFlags, allowExplicitOnly: allowExplicit });
  } else if (legs.length) {
    chain = legs;
    allowExplicit = confirmGate(next, chain.filter(added), legFlags, spec);
    for (const leg of legs) checkLeg(next, leg, { ...legFlags, allowExplicitOnly: allowExplicit });
    if (new Set(legs).size !== legs.length) fail('a leg is named twice: each one is tried once, in order');
  } else if (spec.allowExplicitOnly || spec.noAllowExplicitOnly || spec.localOnly || spec.noLocalOnly) {
    if (!exists) fail(`no alias named "${name}" — keysmith alias ${name} <adapter/model> [<adapter/model>…] creates it`);
    chain = current;
    for (const leg of chain) checkLeg(next, leg, { ...legFlags, allowExplicitOnly: allowExplicit });
  } else {
    if (!exists) fail(`no alias named "${name}" — keysmith alias ${name} <adapter/model> [<adapter/model>…] creates it`);
    return { doc: next, result: { name, chain: current, deleted: false, changed: false, allowExplicitOnly: aliasAllowsExplicitOnly(next, name), localOnly: isLocalOnlyAlias(next, name) }, warnings: [] };
  }

  next.aliases[name] = chain;
  setPolicy(next, name, { allowExplicitOnly: allowExplicit, localOnly });
  return { doc: next, result: { name, chain, deleted: false, changed: true, allowExplicitOnly: allowExplicit, localOnly }, warnings: [] };
}
