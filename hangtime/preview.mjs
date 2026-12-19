import { fileSource } from './source.mjs';
import {ALL_FORMATS, Input, VideoSampleSink} from './vendor/mediabunny.min.mjs';

// Some embedded browsers expose WebCodecs but cannot start a blob-backed
// video element. Read the same samples as the exporter without playing a URL.
// Only the preview is silent. The MP4 encoder still uses the original track.
export async function previewFrames(clip, canvas, plan, start, animate, signal, present) {
  signal.throwIfAborted();
  const input = new Input({source: fileSource(clip.file, signal), formats: ALL_FORMATS});
  const release = () => input.dispose();
  signal.addEventListener('abort', release, {once: true});
  try {
    const track = await input.getPrimaryVideoTrack();
    const origin = await track.getFirstTimestamp();
    const sink = new VideoSampleSink(track);
    const ctx = canvas.getContext('2d', {alpha: false});
    const fps = 24;
    const count = animate ? Math.max(1, Math.ceil((plan.duration - start) * fps)) : 1;
    const times = Array.from({length: count}, (_, i) =>
      origin + Math.min(clip.duration - .0001, plan.at(start + i / fps).time));
    let index = 0, base;
    for await (const frame of sink.samplesAtTimestamps(times)) {
      try {
        signal.throwIfAborted();
        if (!frame) throw new Error('画面不可用');
        const offset = index++ / fps;
        base ??= performance.now();
        // If decoding falls behind, resume smoothly instead of racing to catch up.
        const due = base + offset * 1000;
        while (performance.now() < due) {
          await new Promise(requestAnimationFrame);
          signal.throwIfAborted();
        }
        base += Math.max(0, performance.now() - due - 50);
        frame.draw(ctx, 0, 0, canvas.width, canvas.height);
        present(start + offset);
      } finally {
        frame?.close();
      }
    }
  } finally {
    signal.removeEventListener('abort', release);
    release();
  }
}
