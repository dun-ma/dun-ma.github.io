import { fileSource } from './source.mjs';
import {
  ALL_FORMATS, AudioSample, AudioSampleSink, AudioSampleSource,
  BufferTarget, CanvasSource, Input, Mp4OutputFormat, Output, VideoSampleSink,
  canEncodeAudio, canEncodeVideo,
} from './vendor/mediabunny.min.mjs';

const FPS = 30;
const checkAbort = signal => {
  if (signal?.aborted) throw signal.reason ?? new DOMException('已取消导出', 'AbortError');
};

async function videoFormat(track) {
  const w = await track.getDisplayWidth();
  const h = await track.getDisplayHeight();
  // H.264 requires even dimensions. Constrain the short edge as well as the long
  // edge so 9:16 phone recordings keep the same pixel budget as 16:9 footage.
  for (const [long, short] of [[1920, 1080], [1280, 720]]) {
    const scale = Math.min(1, long / Math.max(w, h), short / Math.min(w, h));
    const width = Math.max(2, 2 * Math.round(w * scale / 2));
    const height = Math.max(2, 2 * Math.round(h * scale / 2));
    const bitrate = Math.max(1_500_000, width * height * 5);
    if (await canEncodeVideo('avc', {width, height, bitrate, frameRate: FPS})) {
      return {width, height, bitrate};
    }
  }
  throw new Error('当前浏览器无法导出 H.264 视频。请用新版 Chrome、Edge 或 Safari 打开。');
}

export async function readAudio(input, first, duration, signal) {
  const track = await input.getPrimaryAudioTrack();
  if (!track || !await track.canDecode()) return null;
  const sampleRate = await track.getSampleRate();
  const channels = Math.min(2, await track.getNumberOfChannels());
  const bitrate = channels === 1 ? 96_000 : 160_000;
  if (sampleRate > 96_000 || !await canEncodeAudio('aac', {
    sampleRate, numberOfChannels: channels, bitrate,
  })) return null;

  const count = Math.ceil(duration * sampleRate);
  const planes = Array.from({length: channels}, () => new Float32Array(count + 1));
  const sink = new AudioSampleSink(track);
  let framesRead = 0;
  for await (const sample of sink.samples(first - 0.1, first + duration)) {
    try {
      checkAbort(signal);
      if (sample.sampleRate !== sampleRate) return null;
      // Align by timestamp, including edit lists, initial AAC priming and gaps.
      const offset = Math.round((sample.timestamp - first) * sampleRate);
      const frameOffset = Math.max(0, -offset);
      const start = Math.max(0, offset);
      const frameCount = Math.min(sample.numberOfFrames - frameOffset, count - start);
      if (frameCount <= 0) continue;
      planes.forEach((plane, planeIndex) => {
        sample.copyTo(plane.subarray(start, start + frameCount), {
          planeIndex, format: 'f32-planar', frameOffset, frameCount,
        });
      });
      framesRead += frameCount;
    } finally {
      sample.close();
    }
  }
  return framesRead ? {planes, sampleRate, bitrate} : null;
}

// Sample the same time map as the video every ~1.5 ms and interpolate within
// each interval. A held frame must go silent, not replay a single PCM value.
export function* retimeAudio({planes, sampleRate}, plan) {
  const stride = 64;
  const total = Math.ceil(sampleRate * plan.duration);
  const steps = Math.ceil(total / stride);
  const times = new Float64Array(steps + 1);
  const gains = new Float32Array(steps + 1);
  const gainStep = stride / (sampleRate * 0.045);
  for (let i = 0; i <= steps; i++) {
    const point = plan.at(Math.min(i * stride / sampleRate, plan.duration));
    times[i] = Math.min(planes[0].length - 2, Math.max(0, point.time * sampleRate));
    gains[i] = point.rate === 0 ? 0 : Math.min(1, (gains[i - 1] ?? 0) + gainStep);
  }
  // Fade both sides of the freeze, including starts and ends inside a hold.
  gains[steps] = 0;
  for (let i = steps - 1; i >= 0; i--) gains[i] = Math.min(gains[i], gains[i + 1] + gainStep);

  const chunk = 8192;
  for (let start = 0; start < total; start += chunk) {
    const length = Math.min(chunk, total - start);
    const data = new Float32Array(length * planes.length);
    for (let j = 0; j < length; j += stride) {
      const k = (start + j) / stride;
      if (!gains[k] && !gains[k + 1]) continue;
      const n = Math.min(stride, length - j);
      const delta = (times[k + 1] - times[k]) / n;
      const fade = (gains[k + 1] - gains[k]) / n;
      for (let channel = 0; channel < planes.length; channel++) {
        const plane = planes[channel];
        for (let i = 0; i < n; i++) {
          const pos = times[k] + delta * i;
          const left = Math.floor(pos);
          const pcm = plane[left] + (pos - left) * (plane[left + 1] - plane[left]);
          data[channel * length + j + i] = pcm * (gains[k] + fade * i);
        }
      }
    }
    yield new AudioSample({
      data, timestamp: start / sampleRate, format: 'f32-planar',
      numberOfChannels: planes.length, sampleRate,
    });
  }
}

async function startMovie(canvas, bitrate, audio, plan, signal, onProgress) {
  const output = new Output({
    format: new Mp4OutputFormat({fastStart: 'in-memory'}),
    target: new BufferTarget(),
  });
  const video = new CanvasSource(canvas, {codec: 'avc', bitrate});
  output.addVideoTrack(video, {frameRate: FPS});
  const sound = audio && new AudioSampleSource({codec: 'aac', bitrate: audio.bitrate});
  if (sound) output.addAudioTrack(sound);
  try {
    await output.start();
    if (sound) {
      for (const sample of retimeAudio(audio, plan)) {
        try {
          checkAbort(signal);
          await sound.add(sample);
          onProgress(0.04 + 0.06 * sample.timestamp / plan.duration);
        } finally {
          sample.close();
        }
      }
      sound.close();
    }
    return {video, output, hasAudio: !!sound};
  } catch (error) {
    await output.cancel().catch(() => {});
    checkAbort(signal);
    // Some platforms advertise AAC support but fail at encoder startup.
    if (audio) return startMovie(canvas, bitrate, null, plan, signal, onProgress);
    throw error;
  }
}

/** Render the preview's output-to-source map entirely on the local device. */
export async function render(file, plan, {signal, onProgress = () => {}, sound = true} = {}) {
  checkAbort(signal);
  if (!Number.isFinite(plan.duration) || plan.duration <= 0) throw new Error('成片时长无效。');
  const input = new Input({source: fileSource(file, signal), formats: ALL_FORMATS});
  const cancel = () => input.dispose();
  signal?.addEventListener('abort', cancel, {once:true});
  let movie;
  try {
    onProgress(0);
    const track = await input.getPrimaryVideoTrack();
    if (!track || !await track.canDecode()) {
      throw new Error('当前浏览器无法解码这段视频，请换用 H.264 编码的 MP4。');
    }
    const first = await track.getFirstTimestamp();
    const end = await track.computeDuration();
    const {width, height, bitrate} = await videoFormat(track);
    const canvas = typeof OffscreenCanvas === 'function'
      ? new OffscreenCanvas(width, height) : document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', {alpha: false});
    if (!ctx) throw new Error('无法创建视频画布，请关闭部分标签页后重试。');
    ctx.imageSmoothingQuality = 'high';

    checkAbort(signal);
    let audio = sound ? await readAudio(input, first, end - first, signal).catch(() => null) : null;
    checkAbort(signal);
    onProgress(0.04);
    movie = await startMovie(canvas, bitrate, audio, plan, signal, onProgress);
    audio = null; // Release the PCM before allocating the output video buffer.

    const count = Math.ceil(plan.duration * FPS - 1e-7);
    const frames = Array.from({length: count}, (_, i) => plan.at(i / FPS));
    const times = frames.map(({time}) => Math.max(first, Math.min(end - 1e-6, first + time)));
    const sink = new VideoSampleSink(track);
    let i = 0;
    for await (const frame of sink.samplesAtTimestamps(times)) {
      try {
        checkAbort(signal);
        if (!frame) throw new Error('无法读取视频中的部分画面，请换一段视频。');
        const {x, y, zoom} = frames[i];
        // VideoSample.draw applies the track's rotation and mirroring first.
        frame.draw(ctx, width * (1 - zoom) * x, height * (1 - zoom) * y, width * zoom, height * zoom);
        // MP4 uses a 1/FPS timebase. A fractional last sample can round down
        // to zero ticks, so always finish on a complete output frame.
        await movie.video.add(i / FPS, 1 / FPS, {keyFrame: i % (FPS * 2) === 0});
      } finally {
        frame?.close();
      }
      if (++i % 4 === 0) onProgress(0.1 + 0.88 * i / count);
    }
    if (i !== count) throw new Error('视频没有完整导出，请重试。');
    movie.video.close();
    checkAbort(signal);
    await movie.output.finalize();
    checkAbort(signal);
    const blob = new Blob([movie.output.target.buffer], {type: 'video/mp4'});
    onProgress(1);
    return {blob, hasAudio: movie.hasAudio};
  } catch (error) {
    if (movie?.output.state === 'started') await movie.output.cancel().catch(() => {});
    checkAbort(signal);
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancel);
    input.dispose();
  }
}
