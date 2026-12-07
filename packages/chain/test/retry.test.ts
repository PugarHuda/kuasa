import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withRetry } from '../src/index.js';

test('withRetry: transient node errors (429 / UNAVAILABLE) are retried; others fail at once; sync calls pass through', async () => {
  let n = 0, m = 0;
  const c = withRetry({
    async busy() { n++; if (n < 3) throw Object.assign(new Error('Received HTTP status code 429'), { code: 'UNAVAILABLE' }); return n; },
    async broken() { m++; throw new Error('contract rejected'); },
    sync() { return 'x'; },
  }, [1, 1, 1]);
  assert.equal(await c.busy(), 3);
  await assert.rejects(c.broken(), /contract rejected/);
  assert.equal(m, 1);
  assert.equal(c.sync(), 'x');
});

test('a facilitator signer behind withRetry rides out a throttled node while waiting for finalization (the payment was already broadcast)', async () => {
  let waits = 0;
  const signer = withRetry({
    async waitForFinalization(txHash: string) { if (++waits < 3) throw new Error('Received HTTP status code 429'); return { txHash, status: 'finalized' }; },
  }, [1, 1, 1]);
  assert.deepEqual(await signer.waitForFinalization('ab'), { txHash: 'ab', status: 'finalized' });
  assert.equal(waits, 3);
});
