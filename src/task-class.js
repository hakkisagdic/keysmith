/**
 * Task classes: `taskClasses` maps a label the client sends (`x-keysmith-tag`) to a model and an
 * effort, so the choice of both for a kind of work ("classify", "code") is one table in the config
 * and not a setting in every client. Off without the table; a request whose label is no class runs
 * as it always did. No model is asked to find the class: the client names it.
 */
import { isLevel } from './effort.js';
import { LlmError } from './util.js';
import { parseTag } from './usage.js';

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const FIELDS = new Set(['model', 'effort', 'note']);

/** `taskClasses` read: `{ classes, errors }`. `classes` maps a label to `{ model, effort }`; an entry that is not what it must be is left out and named. */
export function resolveTaskClasses(cfg) {
  const table = cfg?.taskClasses;
  if (table === undefined || table === null) return { classes: new Map(), errors: [] };
  if (!isObj(table)) return { classes: new Map(), errors: ['taskClasses must be an object: { "<label>": { "model": "<route>", "effort": "<level>" } }'] };
  const classes = new Map();
  const errors = [];
  for (const [name, c] of Object.entries(table)) {
    const wrong = !parseTag(name) ? 'the label must be 1–40 characters of letters, digits, ".", "_" or "-"'
      : !isObj(c) ? 'must be an object'
      : typeof c.model !== 'string' || !c.model.trim() ? 'model must name an alias, a virtual model or <adapter>/<model>'
      : c.effort != null && !isLevel(c.effort) ? 'effort must be the name of an effort level, like "high"'
      : Object.keys(c).find((k) => !FIELDS.has(k)) ? `unknown field ${JSON.stringify(Object.keys(c).find((k) => !FIELDS.has(k)))}`
      : null;
    if (wrong) errors.push(`taskClasses ${JSON.stringify(name)}: ${wrong} — this class is not used`);
    else classes.set(name, { model: c.model.trim(), effort: c.effort ?? null });
  }
  return { classes, errors };
}

/**
 * `body` as its class has it: the class's model in place of the body's, and its effort where the
 * request chose none, written in the spelling of its face — so a relay that sends the body on
 * verbatim carries both. `face`: "openai" (chat), "responses", "anthropic", or null for a request
 * that takes no effort (count_tokens). `{ body, taskClass }`, `taskClass` null when the label is no class.
 */
export function applyTaskClass(body, label, cfg, face) {
  const name = parseTag(label);
  const c = name && isObj(body) ? resolveTaskClasses(cfg).classes.get(name) : null;
  if (!c) return { body, taskClass: null };
  const out = { ...body, model: c.model };
  const effort = c.effort && face && !choosesEffort(body, face, c.effort) ? c.effort : null;
  if (effort && face === 'anthropic') out.output_config = { ...body.output_config, effort };
  else if (effort && face === 'responses') out.reasoning = { ...body.reasoning, effort };
  else if (effort) out.reasoning_effort = effort;
  return { body: out, taskClass: { name, ...(effort ? { effort } : {}) } };
}

/**
 * Whether the request chose its effort itself, in any spelling its face has (Google's
 * thinking_config too), or chose what no effort goes beside: a provider answers 400 to a
 * `reasoning` with a token budget, or to thinking switched off, next to an effort (the Messages API
 * only from `xhigh` up). One that is malformed is left for requestEffort to refuse.
 */
function choosesEffort(body, face, effort) {
  const holds = (v) => v != null && (!isObj(v) || v.effort != null);
  const off = body.thinking?.type === 'disabled';
  if (face === 'anthropic') return holds(body.output_config) || (off && (effort === 'xhigh' || effort === 'max'));
  if (body.reasoning_effort != null || holds(body.reasoning) || off) return true;
  if (body.reasoning?.max_tokens != null || body.reasoning?.enabled === false) return true;
  return [body.extra_body?.google, body.google].some((g) => isObj(g) && g.thinking_config != null);
}

/** The class a label names, or an error that lists the ones there are (`keysmith route explain --tag`). */
export function taskClassOf(cfg, label) {
  const { classes } = resolveTaskClasses(cfg);
  const c = classes.get(label);
  if (c) return { name: label, ...c };
  throw new LlmError(`no task class "${label}"${classes.size ? `: ${[...classes.keys()].join(', ')}` : ' (the config has no taskClasses)'}`, { status: 400, type: 'invalid_request_error' });
}

/** `keysmith route classes`: one line for each class. */
export function formatTaskClasses(classes) {
  if (!classes.size) return 'no task classes: add taskClasses to the config (docs/adapters.md, "Task classes")';
  const rows = [['class', 'model', 'effort'], ...[...classes].map(([name, c]) => [name, c.model, c.effort || '(the request\'s, or none)'])];
  const width = [0, 1].map((i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => `${r[0].padEnd(width[0])}  ${r[1].padEnd(width[1])}  ${r[2]}`).join('\n');
}
