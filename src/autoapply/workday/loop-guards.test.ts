import test from 'node:test';
import assert from 'node:assert/strict';
import type { Frame } from 'patchright';
import {
  evaluateWorkdayLoopAndRecover,
  resetWorkdayLoopState,
  type WorkdayLoopState,
} from './loop-guards.js';

function makeMockFrame(header: string, getSig: () => string): Frame {
  let calls = 0;
  return {
    url: () => 'http://127.0.0.1/apply',
    isDetached: () => false,
    evaluate: () => Promise.resolve(++calls === 1 ? `hdr:${header}|prog:` : getSig()),
  } as unknown as Frame;
}

void test('TKT-101: healed is false when FastPass fills 0 fields', async () => {
  const state: WorkdayLoopState = { lastStepHash: 'hdr:My Experience|prog:', consecutiveCount: 1 };
  const res = await evaluateWorkdayLoopAndRecover(
    makeMockFrame('My Experience', () => 'a=1|b='),
    state,
    () => Promise.resolve({ attempted: 10, filled: 0, errors: 0 })
  );
  assert.equal(res.loopDetected, true);
  assert.equal(res.healed, false);
});

void test('TKT-101: healed is true only when filled > 0 AND DOM value signature mutates', async () => {
  let sig = 'a=|b=';
  const state: WorkdayLoopState = { lastStepHash: 'hdr:My Experience|prog:', consecutiveCount: 1 };
  const res = await evaluateWorkdayLoopAndRecover(
    makeMockFrame('My Experience', () => sig),
    state,
    () => {
      sig = 'a=Morgan Stanley|b=';
      return Promise.resolve({ attempted: 2, filled: 1, errors: 0 });
    }
  );
  assert.equal(res.loopDetected, true);
  assert.equal(res.healed, true);
});

void test('TKT-102: resetWorkdayLoopState requires 2 full stalls on the following step', async () => {
  const state: WorkdayLoopState = { lastStepHash: 'hdr:Step 1|prog:', consecutiveCount: 2 };
  resetWorkdayLoopState(state);

  const firstStall = await evaluateWorkdayLoopAndRecover(
    makeMockFrame('Step 2', () => 'x=1'),
    state,
    () => Promise.resolve({ attempted: 0, filled: 0, errors: 0 })
  );
  assert.equal(firstStall.loopDetected, false);
  assert.equal(state.consecutiveCount, 1);
});
