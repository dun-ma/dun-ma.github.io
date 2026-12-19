import {
  ALL_FORMATS, AudioSampleSource, EncodedPacketSink, EncodedVideoPacketSource,
  Input, Mp4OutputFormat, Output, StreamTarget,
} from './vendor/mediabunny.min.mjs';
import {fileSource} from './source.mjs';
import {readAudio, retimeAudio} from './export.mjs';

// Invert the monotone preview clock. The left edge of a flat interval is
// intentional: the selected frame appears before its hold, the next one after.
function outputTime(plan, sourceTime) {
  let low = 0, high = plan.duration;
  if (sourceTime <= 0) return 0;
  for (let i = 0; i < 34; i++) {
    const mid = (low + high) / 2;
    if (plan.at(mid).time < sourceTime - 1e-8) low = mid;
    else high = mid;
  }
  return high;
}

// The muxer streams media in chunks then patches the reserved MP4 header.
// Use Blob slices for those few patches instead of allocating another full
// ArrayBuffer the size of a phone recording.
function blobTarget() {
  let parts = [], length = 0;
  const target = new StreamTarget(new WritableStream({
    write({position, data}) {
      if (position === length) {
        parts.push(new Blob([data]));
      } else {
        const previous = new Blob(parts);
        parts = [previous.slice(0, position), data, previous.slice(position + data.length)];
      }
      length = Math.max(length, position + data.length);
    },
  }));
  return {target, finish: () => new Blob(parts, {type: 'video/mp4'})};
}

async function writeMovie(track, plan, options, audio) {
  const {signal, progress, codec, first, packetCount, metadata} = options;
  const destination = blobTarget();
  const output = new Output({
    target: destination.target, format: new Mp4OutputFormat({fastStart: 'reserve'}),
  });
  const video = new EncodedVideoPacketSource(codec);
  output.addVideoTrack(video, metadata);
  const sound = audio && new AudioSampleSource({codec: 'aac', bitrate: audio.bitrate});
  if (sound) {
    output.addAudioTrack(sound, {
      maximumPacketCount: Math.ceil(plan.duration * audio.sampleRate / 512) + 16,
    });
  }
  try {
    await output.start();
    if (sound) {
      for (const sample of retimeAudio(audio, plan)) {
        try {
          signal?.throwIfAborted();
          await sound.add(sample);
          progress(.05 + .08 * sample.timestamp / plan.duration);
        } finally {
          sample.close();
        }
      }
      sound.close();
    }

    // Keep decoder order: sorting by presentation time would break B-frames.
    // The muxer infers DTS from the ordered presentation instants. Its last
    // decode sample therefore needs the duration of the last displayed frame.
    const sink = new EncodedPacketSink(track);
    let count = 0, lastTime = 0, lastYield = performance.now();
    for await (const packet of sink.packets()) {
      signal?.throwIfAborted();
      const time = packet.timestamp - first;
      const timestamp = outputTime(plan, time);
      lastTime = Math.max(lastTime, timestamp);
      const duration = ++count === packetCount
        ? plan.duration - lastTime
        : outputTime(plan, time + packet.duration) - timestamp;
      await video.add(packet.clone({timestamp, duration: Math.max(0, duration)}));
      if (count % 10 === 0) progress(.13 + .85 * count / packetCount);
      if (performance.now() - lastYield > 45) {
        await new Promise(resolve => setTimeout(resolve, 0));
        lastYield = performance.now();
      }
    }
    if (count !== packetCount) throw new Error('视频读取不完整，请重新选择原片。');
    video.close();
    signal?.throwIfAborted();
    await output.finalize();
    signal?.throwIfAborted();
    return {blob: destination.finish(), hasAudio: !!sound};
  } catch (error) {
    if (output.state === 'started') await output.cancel().catch(() => {});
    signal?.throwIfAborted();
    if (sound) return writeMovie(track, plan, options, null);
    throw error;
  }
}

// No VideoEncoder/VideoDecoder required. Pixels stay unchanged, so the caller
// must disable the camera push and preserve the original codec and rotation.
export async function remux(file, plan, {signal, onProgress = () => {}, sound = true} = {}) {
  signal?.throwIfAborted();
  const input = new Input({source: fileSource(file, signal), formats: ALL_FORMATS});
  const cancel = () => input.dispose();
  signal?.addEventListener('abort', cancel, {once: true});
  try {
    onProgress(0);
    const track = await input.getPrimaryVideoTrack();
    const codec = await track?.getCodec();
    const decoderConfig = await track?.getDecoderConfig();
    if (!['avc', 'hevc'].includes(codec) || !decoderConfig) {
      throw new Error('兼容模式需要 H.264 或 HEVC 编码的 MP4 或 MOV 文件。');
    }
    const first = await track.getFirstTimestamp();
    const duration = await track.computeDuration() - first;
    const {packetCount} = await track.computePacketStats();
    if (!packetCount || !(duration > 0)) throw new Error('视频中没有可用的画面。');
    const metadata = {
      decoderConfig, rotation: await track.getRotation(), flip: await track.getFlip(),
      maximumPacketCount: packetCount,
    };
    signal?.throwIfAborted();
    const audio = sound ? await readAudio(input, first, duration, signal).catch(() => null) : null;
    signal?.throwIfAborted();
    let done = 0;
    const progress = value => { if (value > done) onProgress(done = value); };
    progress(.05);
    const result = await writeMovie(track, plan, {
      signal, progress, codec, first, packetCount, metadata,
    }, audio);
    progress(1);
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancel);
    input.dispose();
  }
}
