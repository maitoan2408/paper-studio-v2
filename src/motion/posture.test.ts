import test from 'node:test';
import assert from 'node:assert/strict';
import { postureCandidates } from './posture.ts';
test('preserve authored push search order, squat first then lean', () => {
  assert.deepEqual(postureCandidates({squatRatios:[0.04,0.12],leanScales:[0,1]}),[
    {squatRatio:0.04,leanScale:0},{squatRatio:0.04,leanScale:1},
    {squatRatio:0.12,leanScale:0},{squatRatio:0.12,leanScale:1},
  ]);
});
