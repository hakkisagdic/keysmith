/**
 * The source check of the usage contract (FAB-5758): only src/leg-usage.js may read a provider's field names,
 * read a count from a usage, build one by hand or combine two. Every other file has the exact number of places
 * it still holds, so a new one fails and a removed one forces its number down. There is no exemption by
 * function. The table is empty when the last slice has landed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const SRC = path.join(import.meta.dirname, '..', 'src');
const CONTRACT = 'leg-usage.js';

const RULES = [
  // S1: a provider's name for a count (the MCP tool `keysmith_usage` is a string, not a property)
  /\b(?:prompt_tokens|completion_tokens|input_tokens|output_tokens|total_tokens|cached_tokens|reasoning_tokens|cache_read_input_tokens|cache_creation_input_tokens|cache_read_tokens|cache_write_tokens|cache_creation_tokens|cached_input_tokens|reasoning_output_tokens|ephemeral_1h_input_tokens|usageMetadata|\w+TokenCount)\b|\.keysmith_usage\b|\bkeysmith_usage['"]?\s*:/g,
  // S2: a count read from a usage
  /\b(?:\w*[uU]sage|u)\??\.(?:input|output|cacheRead|cacheWrite|cacheWrite1h|reasoning|unsplit|total|costUsd|cacheInclusive)\b/g,
  // S3: a copy of a usage, or one made by hand
  /\{\s*\.\.\.\w*[uU]sage\b|\busage:\s*\{\s*\w+/g,
  // S4: a second combiner
  /\bfunction\*?\s+(?:(?:merge|add|max|sum|less|extract|normali[sz]e)\w*Usage|usageGrowth|cacheExclusive)\b|\b(?:(?:merge|add|max|sum|less|extract|normali[sz]e)\w*Usage|usageGrowth|cacheExclusive)\s*=\s*(?:async\s*)?(?:function\b|\w+\s*=>|\([^()]*\)\s*=>)/g,
];

/** What each file still holds: S1, S2, S3, S4. A slice lowers the numbers of its own files, never another's. */
const LEFT = {
  'batch.js': [13, 0, 1, 0],
  'bridge/index.js': [0, 0, 0, 1],
  'cli-adapter.js': [0, 0, 0, 2],
  'cli.js': [0, 2, 0, 0],
  'gateway.js': [0, 0, 0, 1],
  'http-adapter.js': [67, 8, 3, 1],
  'parsers.js': [25, 14, 0, 4],
  'protocols.js': [33, 17, 2, 0],
  'server.js': [42, 2, 1, 3],
  'tools/emulate.js': [0, 0, 0, 2],
  'tools/faces.js': [3, 0, 1, 0],
  'tools/router.js': [0, 0, 0, 2],
  'virtual-models.js': [0, 0, 0, 1],
  'ws-relay.js': [4, 0, 0, 0],
};

/** Text that only names a provider's field. The exact words are taken out before the count, so a read beside them still fails. */
const PROSE = { 'profiles.js': 'emits message and total_tokens stream events' }; // where the Goose profile comes from, for a reader

/** The text without its comments: strings, templates and regular expressions stay, so a `//` inside one hides nothing. */
function code(text) {
  const token = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\[\s\S]|[^'\\\n])*'|"(?:\\[\s\S]|[^"\\\n])*"|`(?:\\[\s\S]|[^`\\])*`|(?<=(?:^|[=(,:;!&|?{}[\]+~>]|\breturn|\bcase)\s*)\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*/g;
  return text.replace(token, (t) => (t.startsWith('//') || t.startsWith('/*') ? ' ' : t));
}

const count = (text) => RULES.map((rule) => (code(text).match(rule) ?? []).length);

function files(dir = SRC) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? files(full) : e.name.endsWith('.js') ? [path.relative(SRC, full).split(path.sep).join('/')] : [];
  });
}

const read = (name) => fs.readFileSync(path.join(SRC, name), 'utf8');

test('no file outside the contract holds more, or fewer, usage reads than the table says', () => {
  const found = {};
  for (const name of files()) {
    if (name === CONTRACT) continue;
    const prose = PROSE[name];
    const text = read(name);
    if (prose) assert.equal(text.split(prose).length, 2, `${name}: the excepted text is there once`);
    const n = count(prose ? text.replace(prose, '') : text);
    if (n.some(Boolean)) found[name] = n;
  }
  assert.deepEqual(found, LEFT);
});

test('the check sees one planted line per rule, also inside a migrated function, and is not fooled by a comment sign in a string', () => {
  const planted = ['const n = raw.prompt_tokens;', 'n += row.usage.input;', 'row.usage = { ...usage };', 'function addUsage(a, b) {}'];
  const name = 'usage.js';
  const source = read(name);
  const before = count(source);
  const inside = '_addRowToSpendState(state, e) {\n';
  assert.ok(source.includes(inside), 'the migrated function this test plants into');
  planted.forEach((line, i) => {
    const want = before.map((n, k) => n + (k === i ? 1 : 0));
    assert.deepEqual(count(`${source}\n${line}\n`), want, `S${i + 1} at the end of the file`);
    assert.deepEqual(count(source.replace(inside, `${inside}    ${line}\n`)), want, `S${i + 1} inside a migrated function`);
  });
  assert.deepEqual(count("const a = '//'; n = u.output; // u.output\n/* u.output */ const b = /['\"`]/; n = evt.usage?.input;"), [0, 2, 0, 0]);
  assert.deepEqual(count("x = { name: 'keysmith_usage' }; y = body.keysmith_usage; z = { keysmith_usage: 'unknown' };"), [2, 0, 0, 0]);
});
