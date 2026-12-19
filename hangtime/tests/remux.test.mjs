import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {ALL_FORMATS, BlobSource, EncodedPacketSink, Input} from '../vendor/mediabunny.min.mjs';
import {makePlan} from '../plan.mjs';
import {remux} from '../remux.mjs';

function sample() {
  const data = readFileSync(new URL('../assets/play.mp4', import.meta.url));
  // Apply a phone display matrix without changing the compressed pictures.
  const tkhd = data.indexOf('tkhd');
  const matrix = tkhd + (data[tkhd + 4] === 1 ? 56 : 44);
  [0, 65536, 0, -65536, 0, 0, 720 * 65536, 0, 0x40000000]
    .forEach((n, i) => data.writeInt32BE(n, matrix + 4 * i));
  return new Blob([data]);
}

async function inspect(blob) {
  const input = new Input({formats: ALL_FORMATS, source: new BlobSource(blob)});
  try {
    const track = await input.getPrimaryVideoTrack();
    const packets = [];
    for await (const packet of new EncodedPacketSink(track).packets()) packets.push(packet);
    return {
      packets, duration: await track.computeDuration(),
      audio: !!await input.getPrimaryAudioTrack(),
      width: await track.getDisplayWidth(), height: await track.getDisplayHeight(),
    };
  } finally {
    input.dispose();
  }
}

test('compatibility export preserves rotation and every B-frame in decoding order', async () => {
  const original = sample();
  const before = await inspect(original);
  const plan = makePlan(before.duration, {time: 2.04, speed: .25, hold: 1.3, push: false});
  const events = [];
  const {blob, hasAudio} = await remux(original, plan, {
    sound: false, onProgress: n => events.push(n),
  });
  assert.equal(blob.type, 'video/mp4');
  assert.equal(hasAudio, false);
  assert.equal(events[0], 0);
  assert.equal(events.at(-1), 1);
  assert.ok(events.every((n, i) => !i || n >= events[i - 1]));
  const after = await inspect(blob);
  assert.equal(after.audio, false);
  assert.equal(after.width, 720);
  assert.equal(after.height, 1280);
  assert.equal(after.packets.length, before.packets.length);
  assert.ok(Math.abs(after.duration - plan.duration) < .00002);
  assert.ok(before.packets.some((p, i, a) => i && a[i-1].timestamp > p.timestamp));
  for (const [i, frame] of after.packets.entries()) {
    assert.deepEqual(frame.data, before.packets[i].data);
    assert.equal(frame.type, before.packets[i].type);
    assert.ok(Math.abs(plan.at(frame.timestamp).time - before.packets[i].timestamp) < .00002);
  }
  const display = after.packets.sort((a,b) => a.timestamp - b.timestamp);
  const held = display.findIndex(p => Math.abs(p.timestamp - plan.freeze) < .00002);
  assert.ok(held >= 0);
  assert.ok(Math.abs(display[held + 1].timestamp - (plan.resume + .02 / .25)) < .00002);
});

test('compatibility export supports cancellation during packet copying', async () => {
  const controller = new AbortController();
  const plan = makePlan(6.54, {time: 3, hold: .8});
  await assert.rejects(remux(sample(), plan, {
    signal: controller.signal, onProgress: n => { if (n > .3) controller.abort(); },
  }), {name: 'AbortError'});
});
