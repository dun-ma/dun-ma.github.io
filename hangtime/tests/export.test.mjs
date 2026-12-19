import {test} from 'node:test';
import assert from 'node:assert/strict';
import {render, retimeAudio} from '../export.mjs';

test('audio follows the same clock as the slow motion, hold and release', () => {
  const sampleRate = 44100;
  const source = Float32Array.from({length: sampleRate * 2 + 1}, (_, i) => i / sampleRate / 2);
  const planes = [source, source.map(x => -x)];
  const plan = {
    duration: 3.50001,
    at(t) {
      if (t < 2) return {time: t / 2, rate: 0.5};
      if (t < 2.5) return {time: 1, rate: 0};
      return {time: t - 1.5, rate: 1};
    },
  };
  const result = planes.map(() => new Float32Array(Math.ceil(plan.duration * sampleRate)));
  let written = 0;
  for (const sample of retimeAudio({planes, sampleRate}, plan)) {
    try {
      assert.equal(sample.timestamp, written / sampleRate);
      result.forEach((data, planeIndex) => sample.copyTo(data.subarray(written), {planeIndex}));
      written += sample.numberOfFrames;
    } finally {
      sample.close();
    }
  }
  assert.equal(written, result[0].length);
  const at = t => result[0][Math.round(t * sampleRate)];
  assert.equal(at(1), 0.25);
  assert.equal(at(2.25), 0);
  assert.equal(at(3), 0.75);
  assert.ok(at(1.98) > 0 && at(1.98) < at(1.9));
  assert.ok(at(2.52) > 0 && at(2.52) < at(2.6));
  assert.ok(result[0].every((v, i) => Number.isFinite(v) && v + result[1][i] === 0));
});

test('a cancelled export exits before opening the input file', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(render(null, null, {signal: controller.signal}), {name: 'AbortError'});
});
