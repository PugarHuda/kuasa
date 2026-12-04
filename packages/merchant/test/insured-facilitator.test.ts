import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { attachCover, coverOf, coverRecord, publicKeyHex, signCoverRecord, verifyCoverRecord } from '../src/insured-facilitator.js';

const { privateKey } = generateKeyPairSync('ed25519');
const pub = publicKeyHex(privateKey);
const requirements = { network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27', asset: 'EUDemo', amount: '20000000', payTo: 'MERCHANT' };
const settle = { success: true, transaction: 'ab'.repeat(32), payer: 'BUYER', network: requirements.network };
const record = coverRecord({ requirements, settle, premium: 300_000n, insurer: 'Kuasa Cover', now: 1_000 });

test('cover record: merchant pays, id is stable per transaction, limit = amount', () => {
  assert.equal(record.paidBy, 'merchant');
  assert.equal(record.premium, '300000');
  assert.equal(record.terms.limit, '20000000');
  assert.equal(record.coverId, coverRecord({ requirements, settle, premium: 1n, insurer: 'x', now: 2 }).coverId);
});

test('signature verifies with the published key, fails on tamper or another key', () => {
  const s = signCoverRecord(record, privateKey);
  assert.equal(verifyCoverRecord(s, pub), true);
  assert.equal(verifyCoverRecord({ ...s, record: { ...record, premium: '1' } }, pub), false);
  const other = publicKeyHex(generateKeyPairSync('ed25519').privateKey);
  assert.equal(verifyCoverRecord(s, other), false);
  assert.equal(verifyCoverRecord({ ...s, publicKey: other }, other), false);
});

test('attachCover adds the record on success only and keeps other extensions', () => {
  const s = signCoverRecord(record, privateKey);
  const out = attachCover({ ...settle, extensions: { bazaar: 1 } }, s);
  assert.equal(out.extensions?.bazaar, 1);
  assert.deepEqual(coverOf(out), s);
  const failed = { success: false, transaction: '' };
  assert.equal(attachCover(failed, s), failed);
});
