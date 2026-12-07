import { test } from 'node:test';
import assert from 'node:assert/strict';

if (process.env.KEYSMITH_TIMING_FIXTURE === '1') {
  test('failing case', () => {
    assert.equal(1, 2);
  });
}
