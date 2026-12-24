import test from 'node:test';
import assert from 'node:assert/strict';
import { matchPrice, mergedPriceEntries } from '../src/usage.js';

const rate = (n) => ({ input: n, output: n, cacheRead: n, cacheWrite: n });

test('a price table is told by its content: an entry changed in place counts at once', () => {
  const pricing = { 'src-a/model-x*': rate(1) };
  assert.equal(matchPrice(pricing, 'src-a', 'model-x1').input, 1);
  pricing['src-a/model-x*'] = rate(2);
  assert.equal(matchPrice(pricing, 'src-a', 'model-x1').input, 2);
  delete pricing['src-a/model-x*'];
  assert.equal(matchPrice(pricing, 'src-a', 'model-x1'), null);
});

test('two tables used in turn never answer for each other, and no table means the built-in prices', () => {
  const a = { 'src-a/m*': rate(1) };
  const b = { 'src-a/m*': rate(5) };
  for (let i = 0; i < 3; i++) {
    assert.equal(matchPrice(a, 'src-a', 'm').input, 1);
    assert.equal(matchPrice(b, 'src-a', 'm').input, 5);
    assert.equal(matchPrice(null, 'src-a', 'm'), null);
  }
  const same = { 'src-a/m*': rate(1) };
  matchPrice(a, 'src-a', 'm');
  a['src-a/m*'].input = 9;
  assert.equal(matchPrice(same, 'src-a', 'm').input, 1);
});

test('pricing many rows does not sort and compile the table again for each row', () => {
  const pricing = { 'src-many/m*': rate(1) };
  let read = 0;
  const RegExpWas = globalThis.RegExp;
  globalThis.RegExp = class extends RegExpWas {
    constructor(...args) {
      super(...args);
      read++;
    }
  };
  try {
    matchPrice(pricing, 'src-many', 'm1');
    const first = read;
    assert.ok(first > 0 && first <= 2 * mergedPriceEntries(pricing).length + 2);
    for (let i = 0; i < 50; i++) matchPrice(pricing, 'src-many', `m${i}`);
    assert.equal(read, first);
  } finally {
    globalThis.RegExp = RegExpWas;
  }
});
