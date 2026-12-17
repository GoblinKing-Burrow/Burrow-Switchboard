import test from 'node:test';
import assert from 'node:assert/strict';
import { observe } from '../server/telemetry.mjs';

test('optional observation preserves values, rejection identity and callback count', async () => {
  for (const telemetry of [undefined, {}, { observe(phase, work) {
    assert.equal(typeof this.observe, 'function');
    assert.equal(arguments.length, 2);
    assert.equal(phase, 'persist');
    return work();
  } }]) {
    const context = { telemetry };
    const value = { private: 'not-an-attribute' }, failure = new Error('dependency failed');
    let calls = 0;
    assert.equal(await observe(context, 'persist', async () => { calls++; return value; }), value);
    await assert.rejects(observe(context, 'persist', async () => { calls++; throw failure; }), error => error === failure);
    assert.equal(calls, 2);
  }
});
