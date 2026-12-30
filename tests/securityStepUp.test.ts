import test from 'node:test';
import assert from 'node:assert/strict';
import { cancelStepUp, completeStepUp, waitForStepUp } from '../src/main/securityStepUp.ts';

const code = 'a'.repeat(64);
const state = 'c'.repeat(64);

test('a step-up callback resolves the waiting page with its code', async () => {
  const waiting = waitForStepUp(7, state);
  assert.deepEqual(completeStepUp(`hasht://step-up?code=${code}&state=${state}`), { owner: 7 });
  assert.equal(await waiting, code);
  assert.deepEqual(completeStepUp(`hasht://step-up?code=${code}&state=${state}`), { owner: null }, 'nothing waits after it settled');
});

test('different owners can complete concurrent step-ups independently', async () => {
  const first = waitForStepUp(1, state);
  const secondState = 'd'.repeat(64);
  const second = waitForStepUp(2, secondState);
  assert.deepEqual(completeStepUp(`hasht://step-up?code=${code}&state=${secondState}`), { owner: 2 });
  assert.equal(await second, code);
  assert.deepEqual(completeStepUp(`hasht://step-up?code=${code}&state=${state}`), { owner: 1 });
  assert.equal(await first, code);
});

test('cancel, a newer step-up for the same owner, or a cancelled callback resolve null', async () => {
  const first = waitForStepUp(1, state);
  const secondState = 'd'.repeat(64);
  const second = waitForStepUp(1, secondState);
  assert.equal(await first, null);
  cancelStepUp(2);
  cancelStepUp(1, state);
  assert.deepEqual(completeStepUp(`hasht://step-up?cancelled=1&state=${secondState}`), { owner: 1 });
  assert.equal(await second, null);
  const third = waitForStepUp(3, state);
  cancelStepUp(3);
  assert.equal(await third, null);
});

test('one owner timing out does not expire a later request', async ({ mock }) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const first = waitForStepUp(1, state);
  mock.timers.tick(60_000);
  const secondState = 'd'.repeat(64);
  const second = waitForStepUp(2, secondState);
  mock.timers.tick(120_000);
  assert.equal(await first, null);
  assert.deepEqual(completeStepUp(`hasht://step-up?code=${code}&state=${state}`), { owner: null });
  assert.deepEqual(completeStepUp(`hasht://step-up?code=${code}&state=${secondState}`), { owner: 2 });
  assert.equal(await second, code);
});

test('other links and malformed codes are left alone', async () => {
  assert.equal(completeStepUp(`hasht://auth?request_id=x&code=${code}`), null);
  assert.equal(completeStepUp('not a url'), null);
  const waiting = waitForStepUp(4, state);
  assert.deepEqual(completeStepUp(`hasht://step-up?code=123456&state=${state}`), { owner: null });
  assert.deepEqual(completeStepUp(`hasht://step-up?code=${code}&state=${state}`), { owner: 4 });
  assert.equal(await waiting, code);
});

test('a callback without this step-up\'s state neither settles nor cancels it', async () => {
  const waiting = waitForStepUp(5, state);
  for (const link of [
    `hasht://step-up?code=${'b'.repeat(64)}`,
    `hasht://step-up?code=${'b'.repeat(64)}&state=${'d'.repeat(64)}`,
    'hasht://step-up?cancelled=1',
    `hasht://step-up?cancelled=1&state=${'d'.repeat(64)}`,
  ]) {
    assert.deepEqual(completeStepUp(link), { owner: null }, link);
  }
  assert.deepEqual(completeStepUp(`hasht://step-up?code=${code}&state=${state}`), { owner: 5 });
  assert.equal(await waiting, code);
});
