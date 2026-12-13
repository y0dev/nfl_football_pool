import test from 'node:test';
import assert from 'node:assert/strict';
import { isTestEmailAddress, partitionRecipients } from '../../src/lib/test-email-address';

test('flags placeholder and reserved-domain addresses', () => {
  for (const address of [
    'a@example.com', 'a@example.org', 'a@example.net', 'a@EXAMPLE.co.uk',
    'a@test.com', 'a@test', 'a@test.org', 'a@sundayhuddle.test',
    'a@example.invalid', 'a@foo.example', 'a@localhost', 'a@host.local',
    'Pat <pat@example.com>', '  a@Test.Com.  ',
  ]) {
    assert.equal(isTestEmailAddress(address), true, address);
  }
});

test('allows real-looking addresses', () => {
  for (const address of [
    'a@gmail.com', 'a@sundayhuddle.net', 'test@gmail.com', 'example@outlook.com',
    'a@mytest.com', 'a@examples.com', 'a@test-labs.io', 'a@contest.com', 'not-an-email',
  ]) {
    assert.equal(isTestEmailAddress(address), false, address);
  }
});

test('partitions a recipient list', () => {
  assert.deepEqual(partitionRecipients('a@gmail.com, b@example.com; c@test.com,d@yahoo.com'), {
    allowed: ['a@gmail.com', 'd@yahoo.com'],
    blocked: ['b@example.com', 'c@test.com'],
  });
});
