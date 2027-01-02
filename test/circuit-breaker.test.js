/**
 * The per-adapter circuit breaker registry (src/circuit-breaker.js), on an injected clock:
 * closed to open, open to half-open, the single probe, config validation (K1, K8).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CircuitBreakerRegistry, countsAsFailure, resolveBreakerConfig, retryAfterMs } from '../src/circuit-breaker.js';

function rig(circuitBreaker = { enabled: true }, adapters = null) {
  const clock = { t: 1_000_000 };
  const config = resolveBreakerConfig(circuitBreaker, adapters);
  assert.equal(config.error, null);
  return { clock, reg: new CircuitBreakerRegistry({ config, now: () => clock.t }) };
}

test('K1: closed to open after 3 consecutive failures, half-open after the cooldown, success closes, failure reopens', () => {
  const { clock, reg } = rig();
  assert.equal(reg.check('a').allow, true);
  reg.recordFailure('a', { status: 503 });
  reg.recordFailure('a', { status: 503 });
  assert.equal(reg.snapshot()[0].state, 'closed');
  reg.recordFailure('a', { status: 503 });
  assert.equal(reg.snapshot()[0].state, 'open');
  const v = reg.check('a');
  assert.equal(v.allow, false);
  assert.equal(v.retryAfterMs, 30_000);
  clock.t += 29_999;
  assert.equal(reg.check('a').allow, false);
  clock.t += 1;
  const probe = reg.check('a');
  assert.equal(probe.allow, true);
  assert.equal(probe.state, 'half-open');
  reg.recordSuccess('a');
  assert.equal(reg.snapshot()[0].state, 'closed');
  assert.equal(reg.snapshot()[0].consecutiveFailures, 0);
  // Open again, probe fails: reopened for a full cooldown.
  for (let i = 0; i < 3; i++) reg.recordFailure('a', { status: 500 });
  clock.t += 30_000;
  assert.equal(reg.check('a').allow, true);
  reg.recordFailure('a', { status: 503 });
  assert.equal(reg.snapshot()[0].state, 'open');
  assert.equal(reg.check('a').retryAfterMs, 30_000);
});

test('a success between failures resets the count (consecutive only)', () => {
  const { reg } = rig({ enabled: true, failureThreshold: 2 });
  reg.recordFailure('a', { status: 503 });
  reg.recordSuccess('a');
  reg.recordFailure('a', { status: 503 });
  assert.equal(reg.check('a').allow, true);
});

test('half-open lets exactly one probe out; a release frees the next', () => {
  const { clock, reg } = rig({ enabled: true, failureThreshold: 1 });
  reg.recordFailure('a', { status: 502 });
  clock.t += 30_000;
  assert.equal(reg.check('a').allow, true, 'first caller is the probe');
  assert.equal(reg.check('a').allow, false, 'second caller is told no');
  assert.equal(reg.check('a').allow, false);
  reg.release('a');
  assert.equal(reg.check('a').allow, true, 'an aborted probe frees the slot');
});

test('a probe that never reports is given up on after twice the cooldown', () => {
  const { clock, reg } = rig({ enabled: true, failureThreshold: 1, cooldownMs: 1000 });
  reg.recordFailure('a', { status: 502 });
  clock.t += 1000;
  assert.equal(reg.check('a').allow, true);
  clock.t += 59_000;
  assert.equal(reg.check('a').allow, false);
  clock.t += 1000;
  assert.equal(reg.check('a').allow, true);
});

test('a 429 lengthens the cooldown to its retry-after, never shortens it', () => {
  const { reg } = rig({ enabled: true, failureThreshold: 1 });
  reg.recordFailure('a', { status: 429, retryAfterMs: 120_000 });
  assert.equal(reg.check('a').retryAfterMs, 120_000);
  reg.recordFailure('b', { status: 429, retryAfterMs: 1000 });
  assert.equal(reg.check('b').retryAfterMs, 30_000);
});

test('per-adapter override and an adapter with the breaker off', () => {
  const { reg } = rig({ enabled: true, failureThreshold: 3 }, { a: { circuitBreaker: { failureThreshold: 1 } }, b: { circuitBreaker: { enabled: false } } });
  reg.recordFailure('a', { status: 503 });
  assert.equal(reg.check('a').allow, false);
  for (let i = 0; i < 10; i++) reg.recordFailure('b', { status: 503 });
  assert.equal(reg.check('b').allow, true);
  assert.deepEqual(reg.snapshot().map((x) => x.adapter), ['a']);
});

test('off by default: nothing is recorded, nothing blocked', () => {
  const reg = new CircuitBreakerRegistry({ config: resolveBreakerConfig(undefined, {}) });
  assert.equal(reg.active, false);
  for (let i = 0; i < 10; i++) reg.recordFailure('a', { status: 503 });
  assert.equal(reg.check('a').allow, true);
  assert.deepEqual(reg.snapshot(), []);
});

test('snapshot carries names, counters and times only; reset closes', () => {
  const { reg } = rig({ enabled: true, failureThreshold: 1 });
  reg.recordFailure('a', { status: 503 });
  const [row] = reg.snapshot();
  assert.deepEqual(Object.keys(row).sort(), ['adapter', 'consecutiveFailures', 'cooldownMs', 'failureThreshold', 'lastFailureAt', 'lastStatus', 'probeInFlight', 'retryAfterMs', 'state', 'trips']);
  assert.equal(reg.reset('a'), 1);
  assert.equal(reg.check('a').allow, true);
});

test('K8: a bad value names its field and leaves the breaker off', () => {
  for (const [raw, field] of [
    [{ failureThreshold: 0 }, 'circuitBreaker.failureThreshold'],
    [{ enabled: 'yes' }, 'circuitBreaker.enabled'],
    [{ cooldownMs: -5 }, 'circuitBreaker.cooldownMs'],
    [{ retries: 2 }, 'circuitBreaker has an unknown field "retries"'],
    ['on', 'circuitBreaker must be an object'],
  ]) {
    const r = resolveBreakerConfig(typeof raw === 'object' ? { enabled: true, ...raw } : raw);
    assert.equal(r.enabled, false);
    assert.ok(r.error.includes(field), `${field}: ${r.error}`);
    assert.ok(r.error.includes('stays off'));
  }
  const bad = resolveBreakerConfig({ enabled: true }, { a: { circuitBreaker: { cooldownMs: 0 } } });
  assert.equal(bad.enabled, false);
  assert.ok(bad.error.includes('adapters.a.circuitBreaker.cooldownMs'));
});

test('what counts: network errors, timeouts, 5xx, 408, 429, a refused key (401) or account (402); not other 4xx', () => {
  for (const s of [null, 500, 502, 503, 504, 401, 402, 408, 429]) assert.equal(countsAsFailure(s), true, String(s));
  for (const s of [400, 403, 404, 409, 422]) assert.equal(countsAsFailure(s), false, String(s));
  assert.equal(retryAfterMs('7'), 7000);
  assert.equal(retryAfterMs(undefined), 0);
  assert.equal(retryAfterMs(new Date(1_005_000).toUTCString(), 1_000_000), 5000);
});

test('keyChanged clears oldProbe on rebuild or a second key change so earlier probes cannot open the source', () => {
  const { clock, reg } = rig({ enabled: true, stopAfter: 1, stopMs: 60_000, stopMaxMs: 120_000 });
  const trip = () => {
    reg.recordFailure('a', { status: 401 });
    clock.t += 60_000;
  };

  // Probe out -> key file changes -> reload rebuilds over another account before a new probe.
  trip();
  const p1 = reg.check('a').ticket;
  reg.keyChanged('a');
  reg.keyChanged('a', { rebuilt: true });
  reg.recordSuccess('a', p1);
  assert.equal(reg.peek('a').stopped, true, 'old instance probe must not open a rebuilt source');
  assert.equal(reg.peek('a').blocked, false);
  const p2 = reg.check('a').ticket;
  reg.recordSuccess('a', p2);
  assert.equal(reg.peek('a').state, 'closed');

  // Probe out -> two key changes before any new probe: earlier probe must not open the source.
  trip();
  const p3 = reg.check('a').ticket;
  reg.keyChanged('a');
  reg.keyChanged('a');
  reg.recordSuccess('a', p3);
  assert.equal(reg.peek('a').stopped, true, 'probe from before two key changes must not open the source');

  // A newer probe started between two key changes may still open after its single key change, not the earlier one.
  const p4 = reg.check('a').ticket;
  reg.keyChanged('a');
  reg.recordSuccess('a', p3);
  assert.equal(reg.peek('a').stopped, true);
  reg.recordSuccess('a', p4);
  assert.equal(reg.peek('a').state, 'closed');
});

test('keyChanged on an open or half-open breaker invalidates old-key outcomes and release while keeping outage pauses', () => {
  const { clock, reg } = rig({ enabled: true, failureThreshold: 1, cooldownMs: 30_000, stopAfter: 2, stopMs: 60_000 });
  const old1 = reg.check('a').ticket;
  const old2 = reg.check('a').ticket;
  const old3 = reg.check('a').ticket;
  reg.recordFailure('a', { status: 401, ticket: old1 });
  assert.equal(reg.peek('a').state, 'open');
  assert.equal(reg.peek('a').stopped, undefined);

  reg.keyChanged('a');
  assert.equal(reg.peek('a').blocked, false);
  // Old-key failure must neither re-open nor increment failures into a stop.
  reg.recordFailure('a', { status: 401, ticket: old2 });
  assert.equal(reg.peek('a').blocked, false);
  assert.equal(reg.snapshot().find((x) => x.adapter === 'a').consecutiveFailures, 1);
  // Old-key success from a non-probe request must not close the breaker of the new key.
  reg.recordSuccess('a', old3);
  assert.notEqual(reg.peek('a').state, 'closed');

  // A newer probe is out; old-key release must not clear its probe flag.
  const newer = reg.check('a').ticket;
  assert.equal(reg.peek('a').blocked, true);
  reg.release('a', old2);
  assert.equal(reg.peek('a').blocked, true, 'late release must not free a newer probe');
  assert.equal(reg.check('a').allow, false);
  reg.recordSuccess('a', newer);
  assert.equal(reg.peek('a').state, 'closed');

  // A half-open probe that is asked again with the new key may still close an open (non-stopped) breaker.
  reg.recordFailure('a', { status: 402, ticket: reg.check('a').ticket });
  clock.t += 30_000;
  const retried = reg.check('a').ticket;
  reg.keyChanged('a');
  reg.recordFailure('a', { status: 402, ticket: retried });
  assert.equal(reg.peek('a').blocked, false, 'failed old-key probe counts as late');
  reg.recordSuccess('a', retried);
  assert.equal(reg.peek('a').state, 'closed', 'retried probe closes the breaker');

  // A forced last-resort probe asked again with the new key also closes it, but never after rebuild.
  reg.recordFailure('a', { status: 401, ticket: reg.check('a').ticket });
  const forced = reg.check('a');
  assert.equal(forced.allow, false);
  reg.force('a', forced.ticket);
  reg.keyChanged('a');
  reg.recordSuccess('a', forced.ticket);
  assert.equal(reg.peek('a').state, 'closed');

  reg.recordFailure('a', { status: 401, ticket: reg.check('a').ticket });
  clock.t += 30_000;
  const beforeRebuild = reg.check('a').ticket;
  reg.keyChanged('a', { rebuilt: true });
  reg.recordSuccess('a', beforeRebuild);
  assert.notEqual(reg.peek('a').state, 'closed', 'rebuilt source is not closed by an earlier probe');

  // An outage of the source itself (not 401/402) keeps its pause on a key change.
  reg.recordFailure('b', { status: 502, ticket: reg.check('b').ticket });
  reg.keyChanged('b');
  assert.equal(reg.peek('b').blocked, true, 'outage keeps its cooldown');
  reg.keyChanged('b', { anyStatus: true, rebuilt: true });
  assert.equal(reg.peek('b').blocked, false, 'different address ends the outage pause');
});

test('keyChanged bumps epoch in every state, forgets partial account failures, and keeps outage failures', () => {
  const { reg } = rig({ enabled: true, failureThreshold: 2, cooldownMs: 30_000, stopAfter: 3, stopMs: 60_000 });

  // No prior state (!s): pre-change ticket is invalidated by keyChanged.
  const pre = reg.check('fresh').ticket;
  reg.keyChanged('fresh');
  reg.recordFailure('fresh', { status: 401, ticket: pre });
  assert.equal(reg.snapshot().find((x) => x.adapter === 'fresh'), undefined, 'late failure before any state must not count');

  // Closed state with partial failures from account statuses (401, 402, 403, 429): forgotten and pre-change ticket invalidated.
  for (const status of [401, 402, 403, 429]) {
    const id = `acct-${status}`;
    const t1 = reg.check(id).ticket;
    const t2 = reg.check(id).ticket;
    reg.recordFailure(id, { status, ticket: t1 });
    assert.equal(reg.peek(id).state, 'closed');
    assert.equal(reg.snapshot().find((x) => x.adapter === id).consecutiveFailures, 1);

    reg.keyChanged(id);
    assert.equal(reg.snapshot().find((x) => x.adapter === id).consecutiveFailures, 0, `${status} partial failure must be forgotten`);
    reg.recordFailure(id, { status, ticket: t2 });
    assert.equal(reg.snapshot().find((x) => x.adapter === id).consecutiveFailures, 0, `late ${status} from before keyChanged must not count`);
    // One fresh failure after keyChanged should not immediately open (threshold is 2).
    reg.recordFailure(id, { status: 500, ticket: reg.check(id).ticket });
    assert.equal(reg.peek(id).state, 'closed', `${status} partial failure must not combine with new-key failure to open`);
  }

  // Closed state with outage failures (500, 502, null): partial count stays, while pre-change tickets are still late.
  for (const status of [500, 502, null]) {
    const id = `outage-${status ?? 'net'}`;
    const t1 = reg.check(id).ticket;
    const t2 = reg.check(id).ticket;
    reg.recordFailure(id, { status, ticket: t1 });
    reg.keyChanged(id);
    assert.equal(reg.snapshot().find((x) => x.adapter === id).consecutiveFailures, 1, `outage ${status} failure keeps its count`);
    reg.recordFailure(id, { status, ticket: t2 });
    assert.equal(reg.snapshot().find((x) => x.adapter === id).consecutiveFailures, 1, `late outage ${status} from before keyChanged is ignored`);
    reg.recordFailure(id, { status, ticket: reg.check(id).ticket });
    assert.equal(reg.peek(id).state, 'open', `fresh outage ${status} reaches threshold`);
  }
});

test('keyChanged ends 429 open/stop pauses and always clears oldProbe even on non-account statuses', () => {
  const { clock, reg } = rig({ enabled: true, failureThreshold: 1, cooldownMs: 30_000, stopAfter: 2, stopMs: 60_000 });

  // Open on 429 -> keyChanged ends pause and invalidates late 429s.
  const tOpen = reg.check('r429').ticket;
  const tLate = reg.check('r429').ticket;
  reg.recordFailure('r429', { status: 429, retryAfterMs: 60_000, ticket: tOpen });
  assert.equal(reg.peek('r429').blocked, true);
  reg.keyChanged('r429');
  assert.equal(reg.peek('r429').blocked, false, '429 open pause ends on keyChanged');
  reg.recordFailure('r429', { status: 429, ticket: tLate });
  assert.equal(reg.peek('r429').blocked, false, 'late 429 does not re-open or stop');

  // Stopped on 429 -> keyChanged ends stop pause.
  const p = reg.check('r429').ticket;
  reg.recordFailure('r429', { status: 429, ticket: p });
  assert.equal(reg.peek('r429').stopped, true);
  assert.equal(reg.peek('r429').blocked, true);
  reg.keyChanged('r429');
  assert.equal(reg.peek('r429').blocked, false, '429 stop pause ends on keyChanged');

  // Prior keyChanged({ anyStatus: true }) on a 500 or null stop stored oldProbe;
  // a later keyChanged({ rebuilt: true }) or default keyChanged() must clear oldProbe.
  for (const [id, status, second] of [
    ['old500-rebuilt', 500, { rebuilt: true }],
    ['old500-second', 500, {}],
    ['oldnull-rebuilt', null, { rebuilt: true }],
  ]) {
    reg.recordFailure(id, { status });
    reg.recordFailure(id, { status });
    assert.equal(reg.peek(id).stopped, true);
    clock.t += 60_000;
    const p1 = reg.check(id).ticket;
    reg.keyChanged(id, { anyStatus: true });
    reg.keyChanged(id, second);
    reg.recordSuccess(id, p1);
    assert.equal(reg.peek(id).stopped, true, `${id}: earlier oldProbe must not recover after subsequent keyChanged`);
  }

  // An in-flight probe on a 502 breaker is invalidated and freed on keyChanged without shortening the outage pause.
  reg.recordFailure('outage-probe', { status: 502 });
  clock.t += 30_000;
  const p502 = reg.check('outage-probe').ticket;
  assert.equal(reg.peek('outage-probe').blocked, true);
  reg.keyChanged('outage-probe');
  reg.recordSuccess('outage-probe', p502);
  assert.notEqual(reg.peek('outage-probe').state, 'closed', 'old-key probe must not close 502 breaker');
  reg.recordFailure('outage-probe', { status: 502, ticket: p502 });
  assert.equal(reg.peek('outage-probe').blocked, false, 'invalidated 502 probe must not wedge probe slot or re-open');
});

test('reset and closing a non-stopped breaker on recordSuccess make earlier in-flight failures late', () => {
  const { clock, reg } = rig({ enabled: true, failureThreshold: 1, cooldownMs: 30_000 });

  // Non-stopped open breaker: reset bumps epoch so pre-reset failure cannot re-open it.
  const preReset = reg.check('a').ticket;
  reg.recordFailure('a', { status: 503, ticket: reg.check('a').ticket });
  assert.equal(reg.peek('a').state, 'open');
  assert.equal(reg.reset('a'), 1);
  reg.recordFailure('a', { status: 503, ticket: preReset });
  assert.equal(reg.peek('a').state, 'closed', 'pre-reset failure must not re-open reset breaker');
  assert.equal(reg.snapshot().find((x) => x.adapter === 'a'), undefined);

  // Non-stopped half-open breaker: reset bumps epoch so pre-reset probe failure is ignored.
  reg.recordFailure('b', { status: 503, ticket: reg.check('b').ticket });
  clock.t += 30_000;
  const preResetHalf = reg.check('b').ticket;
  assert.equal(reg.reset('b'), 1);
  reg.recordFailure('b', { status: 503, ticket: preResetHalf });
  assert.equal(reg.peek('b').state, 'closed', 'pre-reset half-open failure must not re-open reset breaker');

  // Non-stopped breaker closed by recordSuccess: slow pre-outage failure is late and does not re-open it.
  const slow = reg.check('c').ticket;
  reg.recordFailure('c', { status: 503, ticket: reg.check('c').ticket });
  assert.equal(reg.peek('c').state, 'open');
  clock.t += 30_000;
  const probe = reg.check('c').ticket;
  reg.recordSuccess('c', probe);
  assert.equal(reg.peek('c').state, 'closed');
  reg.recordFailure('c', { status: 503, ticket: slow });
  assert.equal(reg.peek('c').state, 'closed', 'slow failure from before breaker closed must not immediately re-open it');
  // A fresh failure after closing still opens normally.
  reg.recordFailure('c', { status: 503, ticket: reg.check('c').ticket });
  assert.equal(reg.peek('c').state, 'open');
});
