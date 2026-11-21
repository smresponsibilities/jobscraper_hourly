import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FairLaneSlots } from './lane-slots.js';
import { computeRecommendedLanes } from './health-and-ram-watchdog.js';

test('waiting providers run before a provider starts its second attempt', () => {
  const slots = new FairLaneSlots(() => 1);
  assert.equal(slots.tryAcquire('workday'), true);
  assert.equal(slots.tryAcquire('smartrecruiters'), false);
  assert.equal(slots.tryAcquire('greenhouse'), false);
  assert.equal(slots.shouldCloseBeforeRelease('workday'), true);
  slots.release('workday');
  assert.equal(slots.tryAcquire('workday'), false);
  assert.equal(slots.tryAcquire('greenhouse'), false);
  assert.equal(slots.tryAcquire('smartrecruiters'), true);
  slots.release('smartrecruiters');
  assert.equal(slots.tryAcquire('greenhouse'), true);
  slots.release('greenhouse');
  assert.equal(slots.tryAcquire('workday'), true);
  assert.equal(slots.shouldCloseBeforeRelease('workday'), false);
});

test('shrinking RAM capacity blocks admission and releases excess browsers', () => {
  let capacity = 2;
  const slots = new FairLaneSlots(() => capacity);
  assert.equal(slots.tryAcquire('greenhouse'), true);
  assert.equal(slots.tryAcquire('workday'), true);
  capacity = 1;
  assert.equal(slots.shouldCloseBeforeRelease('workday'), true);
  assert.equal(slots.tryAcquire('smartrecruiters'), false);
  slots.release('workday');
  assert.equal(slots.tryAcquire('smartrecruiters'), false);
  slots.release('greenhouse');
  assert.equal(slots.tryAcquire('smartrecruiters'), true);
});

test('cancelled waiters do not block remaining providers', () => {
  const slots = new FairLaneSlots(() => 1);
  slots.tryAcquire('workday');
  slots.tryAcquire('greenhouse');
  slots.tryAcquire('smartrecruiters');
  slots.release('greenhouse');
  slots.release('workday');
  assert.equal(slots.tryAcquire('smartrecruiters'), true);
  slots.release('smartrecruiters');
  slots.release('smartrecruiters');
  assert.equal(slots.tryAcquire('workday'), true);
});

test('calibrated RAM-safe lane table: daytime (sleepMode=false) strictly limits to 1 lane', () => {
  assert.equal(computeRecommendedLanes(5.0, 40, 0, false).recommendedLaneCount, 1);
  assert.equal(computeRecommendedLanes(3.8, 50, 0, false).recommendedLaneCount, 1);
  assert.equal(computeRecommendedLanes(2.0, 70, 0, false).recommendedLaneCount, 1);
  assert.equal(computeRecommendedLanes(0.5, 96, 0, false).recommendedLaneCount, 1);
  assert.equal(computeRecommendedLanes(0.5, 96, 0, false).healthStatus, 'CRITICAL_RAM_RECOVERY');
});

test('calibrated RAM-safe lane table: overnight sleep mode (sleepMode=true) for 7.36 GB host', () => {
  // Emergency floor: FreeRAM < 0.8 GB -> 1 lane, CRITICAL_RAM_RECOVERY
  const emergency = computeRecommendedLanes(0.75, 85, 0, true);
  assert.equal(emergency.recommendedLaneCount, 1);
  assert.equal(emergency.healthStatus, 'CRITICAL_RAM_RECOVERY');

  // FreeRAM < 1.8 GB -> 1 lane, THROTTLE_DOWN_LOW_RAM
  const lowRam = computeRecommendedLanes(1.4, 75, 0, true);
  assert.equal(lowRam.recommendedLaneCount, 1);
  assert.equal(lowRam.healthStatus, 'THROTTLE_DOWN_LOW_RAM');

  // 1.8 GB - 3.2 GB -> 2 lanes, NORMAL
  const twoLanes = computeRecommendedLanes(2.5, 65, 0, true);
  assert.equal(twoLanes.recommendedLaneCount, 2);
  assert.equal(twoLanes.healthStatus, 'NORMAL');

  // > 3.5 GB -> 3 lanes (hard cap = 3; never 4 on 8 GB RAM!)
  const threeLanes = computeRecommendedLanes(3.8, 50, 0, true);
  assert.equal(threeLanes.recommendedLaneCount, 3);
  assert.equal(threeLanes.healthStatus, 'OPTIMAL_SCALE_UP');

  // Hard cap = 3 even with 16 GB free RAM
  const hugeRam = computeRecommendedLanes(16.0, 20, 0, true);
  assert.equal(hugeRam.recommendedLaneCount, 3, 'Must never exceed 3 lanes on host');
});

test('wake transition: sleep mode deactivation gracefully clamps FairLaneSlots to 1 lane at job boundary', () => {
  let sleepMode = true;
  let freeRam = 4.0;
  const slots = new FairLaneSlots(() => computeRecommendedLanes(freeRam, 50, 0, sleepMode).recommendedLaneCount);

  // In sleep mode with 4.0 GB free RAM: 3 lanes can be acquired
  assert.equal(slots.tryAcquire('workday'), true);
  assert.equal(slots.tryAcquire('greenhouse'), true);
  assert.equal(slots.tryAcquire('smartrecruiters'), true);

  // User wakes up: sleepMode becomes false
  sleepMode = false;

  // At the next job boundary, excess lanes are flagged to close
  assert.equal(slots.shouldCloseBeforeRelease('workday'), true);
  assert.equal(slots.shouldCloseBeforeRelease('greenhouse'), true);
  assert.equal(slots.shouldCloseBeforeRelease('smartrecruiters'), true);

  // Workday and Greenhouse finish and release
  slots.release('workday');
  slots.release('greenhouse');

  // New acquire attempts for other providers are rejected because daytime capacity is 1
  assert.equal(slots.tryAcquire('ashby'), false);

  // When smartrecruiters finishes, only 1 slot can be acquired
  slots.release('smartrecruiters');
  assert.equal(slots.tryAcquire('ashby'), true);
  assert.equal(slots.tryAcquire('workday'), false);
});

