import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCheck, parseConfig } from '../src/validate.ts';

const check = (steps: unknown) => () => parseCheck('x', { must: 'It works', steps });

test('accepts a normal check', () => {
  assert.equal(parseCheck('x', { must: 'It works', steps: [{ open: '/' }, { see: 'Hello' }] }).must, 'It works');
});
test('refuses checks that prove nothing', () => {
  assert.throws(check([{ open: '/' }, { click: 'Save' }]), /proves nothing/);
  assert.throws(check([]), /non-empty/);
  assert.throws(check([{ open: '/' }, { 'not-see': 'Error' }, { at: '/' }]), /before "not-see"/);
});
test('refuses unknown or mistyped steps', () => {
  assert.throws(check([{ open: '/' }, { look: 'x' }]), /exactly one of/);
  assert.throws(check([{ open: '/' }, { fill: 'Email' }, { see: 'x' }]), /also needs "with"/);
  assert.throws(check([{ open: '/' }, { see: { name: 'Save', text: 'x' } }]), /only works together/);
  // Guessing which row a button is in deleted the wrong record in tests.
  assert.throws(check([{ open: '/' }, { click: { role: 'button', name: 'Delete', in: 'Task 1' } }, { see: 'x' }]), /unknown key "in"/);
});
test('only ever opens pages of the local app', () => {
  assert.throws(check([{ open: 'https://example.com' }, { see: 'x' }]), /path in the app/);
  assert.throws(check([{ open: '//example.com' }, { see: 'x' }]), /path in the app/);
  assert.throws(() => parseConfig({ url: 'https://myshop.com' }), /on this computer/);
  assert.throws(() => parseConfig({ url: 'http://localhost.evil.com' }), /on this computer/);
  assert.equal(parseConfig({ url: 'http://localhost:3000/' }).url, 'http://localhost:3000');
});
