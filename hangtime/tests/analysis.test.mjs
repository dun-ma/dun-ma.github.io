import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Input, InputVideoTrack } from '../vendor/mediabunny.min.mjs';
import { analyze, MomentFinder } from '../analyze.mjs';

function scene(w, h, { background = 90, pan = 0, ball = null } = {}) {
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = 4 * (y * w + x);
      const gray = background + Math.round(15 * Math.sin((x - pan + 3 * y) / 4)
        + 14 * Math.cos((x - pan - y) / 3));
      rgba[p] = rgba[p + 1] = rgba[p + 2] = gray;
      rgba[p + 3] = 255;
      if (ball && (x - ball.x) ** 2 + (y - ball.y) ** 2 <= 36) {
        rgba[p] = 225; rgba[p + 1] = 96; rgba[p + 2] = 42;
      }
    }
  }
  return rgba;
}

test('vertical footage: a rising ball outranks a hard cut and camera motion', () => {
  const w = 144, h = 256;
  const finder = new MomentFinder(w, h);
  for (let i = 0; i < 75; i++) {
    const ball = i >= 35 && i < 50 ? { x: 78 + (i - 35) * 2, y: 154 - (i - 35) * 7 } : null;
    finder.add(i / 15, scene(w, h, { pan: i * 2, background: i < 18 ? 180 : 70, ball }));
  }
  const [first] = finder.moments(5);
  assert.ok(first.time >= 36 / 15 && first.time < 49 / 15);
  assert.ok(first.x > .5 && first.x < .8);
  assert.ok(first.y > .2 && first.y < .6);
});

test('no motion: return a single centered fallback instead of arbitrary peaks', () => {
  const finder = new MomentFinder(256, 144);
  const frame = scene(256, 144);
  for (let i = 0; i < 50; i++) finder.add(i / 15, frame);
  assert.deepEqual(finder.moments(3.3), [{ time: 1.65, x: .5, y: .5, score: 0 }]);
});

test('spaced peaks are returned in score order, not as adjacent frames', () => {
  const finder = new MomentFinder(256, 144);
  for (let i = 0; i < 150; i++) {
    const offset = i % 45;
    const ball = offset >= 19 && offset < 30 ? { x: 96 + 2 * offset, y: 98 - (offset - 19) * 6 } : null;
    finder.add(i / 15, scene(256, 144, { ball }));
  }
  const picks = finder.moments(10);
  assert.equal(picks.length, 3);
  for (let i = 1; i < picks.length; i++) {
    assert.ok(picks[i - 1].score >= picks[i].score);
    assert.ok(picks.slice(0, i).every(earlier => Math.abs(earlier.time - picks[i].time) > 2));
  }
});

test('a cancelled analysis stops before opening a decoder', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(analyze(new Blob(), { signal: controller.signal }), { name: 'AbortError' });
});

test('metadata includes the display orientation before the first frame is decoded', async t => {
  const bytes = readFileSync(new URL('../assets/play.mp4', import.meta.url));
  // Apply a 90-degree phone rotation to the sample's first track header in memory.
  const header = bytes.indexOf('tkhd');
  assert.ok(header > 0);
  const matrix = header + (bytes[header + 4] === 1 ? 56 : 44);
  [0, 65536, 0, -65536, 0, 0, 720 * 65536, 0, 0x40000000]
    .forEach((n, i) => bytes.writeInt32BE(n, matrix + 4 * i));
  t.mock.method(InputVideoTrack.prototype, 'canDecode', async () => true);
  const controller = new AbortController();
  const events = [];
  await assert.rejects(analyze(new Blob([bytes]), {
    signal: controller.signal,
    onProgress: n => events.push(n),
    onMetadata(info) { events.push(info); controller.abort(); },
  }), { name: 'AbortError' });
  assert.deepEqual(events, [0, { width: 720, height: 1280, duration: 6.54, fps: 50 }]);
});

test('cancellation releases an in-flight read before metadata is available', { timeout: 1500 }, async () => {
  const file = new Blob(['x'.repeat(1024)]);
  const controller = new AbortController();
  file.slice = () => {
    queueMicrotask(() => controller.abort());
    return { stream: () => new ReadableStream(), arrayBuffer: () => new Promise(() => {}) };
  };
  await assert.rejects(analyze(file, { signal: controller.signal }), { name: 'AbortError' });
});

test('unavailable phone files and unsupported HEVC provide specific recovery steps', async t => {
  await assert.rejects(analyze(new Blob()), /文件为空/);
  const file = new Blob(['x'.repeat(1024)]);
  file.slice = () => { throw new DOMException('unavailable', 'NotReadableError'); };
  await assert.rejects(analyze(file), /下载到设备/);
  t.mock.method(Input.prototype, 'getPrimaryVideoTrack', async () => ({
    canDecode: async () => false, getCodec: async () => 'hevc',
  }));
  await assert.rejects(analyze(new Blob(['video'])), /HEVC.*Safari.*H\.264/);
});

test('a stalled video capability probe falls back after metadata without losing the timeline', {timeout:2000}, async t => {
  const entered = Promise.withResolvers();
  t.mock.timers.enable({apis:['setTimeout']});
  t.mock.method(InputVideoTrack.prototype, 'canDecode', () => {
    entered.resolve();
    return new Promise(() => {});
  });
  const file = new Blob([readFileSync(new URL('../assets/play.mp4', import.meta.url))]);
  const result = analyze(file, {allowNative:true});
  await entered.promise;
  t.mock.timers.tick(6001);
  const clip = await result;
  assert.equal(clip.native, true);
  assert.equal(clip.codec, 'avc');
  assert.equal(clip.moments[0].time, clip.duration / 2);
  assert.equal(clip.duration, 6.54);
});

test('cancelling a stalled capability probe never opens compatibility mode', {timeout:2000}, async t => {
  const controller = new AbortController();
  t.mock.method(InputVideoTrack.prototype, 'canDecode', () => {
    controller.abort();
    return new Promise(() => {});
  });
  const file = new Blob([readFileSync(new URL('../assets/play.mp4', import.meta.url))]);
  await assert.rejects(analyze(file, {signal:controller.signal, allowNative:true}), {name:'AbortError'});
});
