import {test} from 'node:test';
import assert from 'node:assert/strict';
import {makePlan} from '../plan.mjs';
test('A continuous source clock through ramps and freeze, including edges', () => {
  for (const time of [0, .1, 1, 4.8, 4.99, 5]) for (const hold of [0, .8, 2]) for (const speed of [.25, .4, .5, .75]) {
    const p = makePlan(5, {time, hold, speed});
    assert.ok(Math.abs(p.at(p.duration).time - 5) < 1e-8);
    assert.ok(Math.abs(p.at(p.freeze).time - time) < 1e-8);
    if (hold) assert.equal(p.at(p.freeze + .5 * hold).rate, 0);
    let prev = 0;
    for (let t = 0; t < p.duration; t += .01) {
      const frame = p.at(t);
      assert.ok(frame.time >= prev - 1e-8 && frame.time <= prev + .010001);
      assert.ok(frame.zoom >= 1 && frame.zoom <= 1.126);
      prev = frame.time;
    }
  }
});
test('No camera move when disabled', () => {
  const plan = makePlan(5, {time: 2, push: false});
  assert.equal(plan.at(plan.freeze + .1).zoom, 1);
});
