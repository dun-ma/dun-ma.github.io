import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { readFileSync } from 'node:fs';
import { ALL_FORMATS, BlobSource, EncodedPacketSink, Input } from '../vendor/mediabunny.min.mjs';
import { fileSource } from '../source.mjs';

const sample = new Blob([readFileSync(new URL('../assets/play.mp4', import.meta.url))]);

function embeddedReader(t, read) {
  t.mock.getter(globalThis, 'navigator', () => ({ userAgent: 'iPhone MicroMessenger/8' }));
  const original = globalThis.FileReader;
  t.after(() => {
    if (original) globalThis.FileReader = original;
    else delete globalThis.FileReader;
  });
  globalThis.FileReader = class {
    readAsArrayBuffer(part) {
      this.readyState = 1;
      read(this, part);
    }
    abort() {
      this.aborted = true;
      this.readyState = 2;
      this.onabort?.();
    }
  };
}

test('regular browsers retain the native BlobSource', () => {
  assert.ok(fileSource(sample) instanceof BlobSource);
});

test('WeChat reads the sample in slices and releases listeners after demuxing', async t => {
  const sizes = [];
  embeddedReader(t, async (reader, part) => {
    sizes.push(part.size);
    part.arrayBuffer = () => assert.fail('a successful FileReader must not trigger a second read');
    reader.result = await Blob.prototype.arrayBuffer.call(part);
    reader.readyState = 2;
    reader.onload();
  });
  const { signal } = new AbortController();
  const input = new Input({ source: fileSource(sample, signal), formats: ALL_FORMATS });
  t.after(() => input.dispose());
  const track = await input.getPrimaryVideoTrack();
  const packets = new EncodedPacketSink(track);
  let count = 0;
  for await (const packet of packets.packets()) {
    assert.ok(packet.byteLength > 0);
    count++;
  }
  assert.equal(count, 327);
  assert.ok(sizes.length > 1 && Math.max(...sizes) <= 1024 * 1024);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});

for (const action of ['abort', 'dispose', 'timeout']) {
  test(`a blocked WeChat read releases the reader on ${action}`, { timeout: 2000 }, async t => {
    const controller = new AbortController();
    const { promise, resolve } = Promise.withResolvers();
    embeddedReader(t, reader => resolve(reader));
    if (action === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] });
    const file = sample.slice();
    if (action === 'timeout') file.slice = () => ({ arrayBuffer: () => new Promise(() => {}) });
    const input = new Input({ source: fileSource(file, controller.signal), formats: ALL_FORMATS });
    t.after(() => input.dispose());
    const pending = input.getPrimaryVideoTrack();
    const reader = await promise;
    if (action === 'timeout') t.mock.timers.tick(30001);
    if (action === 'abort') controller.abort();
    if (action === 'dispose') input.dispose();
    const expected = { timeout: /没有响应.*Safari/, abort: { name: 'AbortError' }, dispose: { name: 'InputDisposedError' } };
    await assert.rejects(pending, expected[action]);
    assert.ok(reader.aborted);
    assert.equal(reader.onload, null);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  });
}

for (const reason of ['stall', 'error']) {
  test(`WeChat retries a FileReader ${reason} on the same slice and remembers success`, async t => {
    const file = sample.slice();
    const started = Promise.withResolvers();
    let attempts = 0;
    embeddedReader(t, reader => {
      attempts++;
      started.resolve(reader);
      if (reason === 'error') reader.onerror();
    });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { signal } = new AbortController();
    for (let pass = 0; pass < 2; pass++) {
      const input = new Input({ source: fileSource(file, signal), formats: ALL_FORMATS });
      t.after(() => input.dispose());
      const pending = input.getPrimaryVideoTrack();
      const reader = await started.promise;
      if (reason === 'stall') t.mock.timers.tick(4001);
      const track = await pending;
      assert.equal(await track.computeDuration(), 6.54);
      assert.equal(reader.onload, null);
      assert.equal(getEventListeners(signal, 'abort').length, 0);
    }
    assert.equal(attempts, 1);
  });
}

test('WeChat reports an actionable error when both readers fail', async t => {
  const file = sample.slice();
  file.slice = () => ({ async arrayBuffer() { throw new Error('no data'); } });
  embeddedReader(t, reader => reader.onerror());
  const input = new Input({ source: fileSource(file), formats: ALL_FORMATS });
  t.after(() => input.dispose());
  await assert.rejects(input.getPrimaryVideoTrack(), /文件.*Safari/);
});

test('cancelling a pending buffer retry ignores a late read result', async t => {
  const file = sample.slice();
  const waiting = Promise.withResolvers(), result = Promise.withResolvers();
  file.slice = () => ({ arrayBuffer() { waiting.resolve(); return result.promise; } });
  embeddedReader(t, reader => reader.onerror());
  const controller = new AbortController();
  const input = new Input({ source: fileSource(file, controller.signal), formats: ALL_FORMATS });
  t.after(() => input.dispose());
  const pending = input.getPrimaryVideoTrack();
  await waiting.promise;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  result.resolve(new ArrayBuffer(131072));
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});
