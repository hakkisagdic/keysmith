// The scope pattern `mcp` opens /mcp. The same pattern names an adapter `mcp` and the virtual
// models `mcp` and `mcp/*`, so a key meant for one would reach the other (FAB-5640, kota r35).
// The name is reserved: such an adapter does not load and such a virtual model is refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Gateway } from '../src/gateway.js';
import { isReservedMcpName, MCP_SCOPE } from '../src/keys.js';
import { validateVirtualModels } from '../src/virtual-models.js';

const stub = () => ({ async *complete() { yield { type: 'text', text: 'ok' }; } });

test('the reserved name is mcp itself and anything under mcp/', () => {
  assert.equal(MCP_SCOPE, 'mcp');
  for (const n of ['mcp', 'mcp/x', 'mcp/a/b']) assert.equal(isReservedMcpName(n), true, n);
  for (const n of ['MCP', 'mcp-x', 'mcpx', 'x/mcp', '', null, undefined, 'claude-api']) assert.equal(isReservedMcpName(n), false, String(n));
});

test('an adapter named mcp does not load, and says why; its neighbours load', () => {
  const gw = new Gateway({ adapters: { mcp: stub(), 'mcp-tools': stub() }, aliases: {} });
  assert.equal(gw.adapters.has('mcp'), false);
  assert.match(String(gw.loadErrors.mcp), /"mcp" is reserved: the scope "mcp" lets a key reach the \/mcp endpoint/);
  assert.equal(gw.adapters.has('mcp-tools'), true, 'only the exact name is reserved');
  assert.equal(gw.loadErrors['mcp-tools'], undefined);
});

test('a configured mcp adapter (not an injected one) does not load either', () => {
  const gw = new Gateway({ adapters: { mcp: { kind: 'http', baseUrl: 'http://127.0.0.1:9/v1', models: ['m'] } }, aliases: {} });
  assert.equal(gw.adapters.has('mcp'), false);
  assert.match(String(gw.loadErrors.mcp), /is reserved/);
});

test('a virtual model named mcp or mcp/* is refused', () => {
  for (const name of ['mcp', 'mcp/fast']) {
    assert.throws(() => validateVirtualModels({ adapters: {}, virtualModels: { [name]: {} } }, { requireAdapter: false }), new RegExp(`invalid virtual model name "${name.replace('/', '\\/')}": "mcp" is reserved`));
  }
});
