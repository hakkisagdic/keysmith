/** The brand files, the page that names them, and the gateway's pages say the same thing. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ICON_LINK, ICON_SVG } from '../src/brand.js';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('the inlined icon is docs/brand/icon.svg', () => {
  const file = read('docs/brand/icon.svg').replace(' role="img" aria-label="keysmith"', '').replace(/>\s+</g, '><').trim();
  assert.equal(ICON_SVG, file);
  assert.equal(Buffer.from(ICON_LINK.match(/base64,([^"]+)"/)[1], 'base64').toString(), file);
});

test('every file the brand page names exists, and every brand file is named', () => {
  const page = read('docs/brand/README.md');
  const files = fs.readdirSync(new URL('../docs/brand', import.meta.url)).filter((f) => f !== 'README.md').sort();
  assert.deepEqual([...new Set(page.match(/[a-z0-9-]+\.(?:svg|png)/g))].sort(), files);
});

test('the accent colors of the pages are the brand page\'s', () => {
  const page = read('docs/brand/README.md');
  const shell = read('src/ui/shell.js');
  const accents = [...shell.matchAll(/--acc:(#[0-9a-f]{6})/g)].map((m) => m[1]);
  assert.deepEqual(accents, ['#9a5b00', '#f5b83d']);
  for (const c of accents) assert.ok(page.includes(c), c);
  assert.match(read('src/status-page.js'), /h1 span\{color:#f5b83d\}/);
});
