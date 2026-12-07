import { test } from 'node:test';
import assert from 'node:assert/strict';

if (process.env.KEYSMITH_TIMING_FIXTURE === '1') {
  test('passing case', () => {
    assert.equal(1 + 1, 2);
  });

  test('passing case with nested subtest', async (t) => {
    await t.test('nested', () => {
      assert.equal(2 + 2, 4);
    });
  });
}
