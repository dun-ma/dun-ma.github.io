import { fileSource } from './source.mjs';
import { ALL_FORMATS, Input, VideoSampleSink } from './vendor/mediabunny.min.mjs';

const unit = x => Math.max(0, Math.min(1, x));
const tile = 12;

// Estimate camera translation before scoring motion. A capped cost keeps the
// players from pulling the background estimate toward their own movement.
function camera(a, b, w, h) {
  let dx = 0, dy = 0, best = Infinity;
  const mx = Math.min(18, w >> 2), my = Math.min(14, h >> 2);
  function check(x, y) {
    const shift = x + y * w;
    let cost = 2 * (Math.abs(x) + Math.abs(y));
    for (let j = my; j < h - my; j += 7) {
      for (let i = j * w + mx; i < (j + 1) * w - mx; i += 8)
        cost += Math.min(36, Math.abs(a[i] - b[i + shift]));
      if (cost > best) return;
    }
    if (cost < best) { best = cost; dx = x; dy = y; }
  }
  check(0, 0);
  if (best > 0) {
    for (let y = -my; y <= my; y += 3)
      for (let x = -mx; x <= mx; x += 3) check(x, y);
    const x0 = dx, y0 = dy;
    for (let y = Math.max(-my, y0 - 2); y <= Math.min(my, y0 + 2); y++)
      for (let x = Math.max(-mx, x0 - 2); x <= Math.min(mx, x0 + 2); x++) check(x, y);
  }
  return { dx, dy };
}

// Extract compact warm-colored components. Painted courts, jerseys and rims
// may also pass this test. Only a coherent ascending track earns a bonus.
function components(mask, queue, w, h) {
  const found = [];
  const neighbors = [-1, 1, -w, w];
  for (let i = w; i < mask.length - w; i++) {
    if (!mask[i]) continue;
    queue[0] = i;
    let n = 1, strength = 0, l = w, r = 0, t = h, b = 0;
    for (let k = 0; k < n; k++) {
      const p = queue[k], x = p % w, y = Math.floor(p / w);
      strength += mask[p] & 127;
      mask[p] = 0;
      l = Math.min(x, l); r = Math.max(x, r);
      t = Math.min(y, t); b = Math.max(y, b);
      for (const offset of neighbors) {
        const j = p + offset;
        if (mask[j] && !(mask[j] & 128)) {
          mask[j] |= 128;
          queue[n++] = j;
        }
      }
    }
    const bw = r - l + 1, bh = b - t + 1;
    if (n < 4 || bw < 2 || bh < 2 || Math.max(bw, bh) > 38 ||
        bw > bh * 2 || bh > bw * 2 || n < bw * bh * 0.42) continue;
    const color = unit((strength / n - 21) / 24);
    const roundness = Math.min(bw / bh, bh / bw) * unit(n / (bw * bh * .7));
    const quality = (.3 + .7 * color) * Math.sqrt(roundness);
    const x = (l + r + 1) / 2, y = (t + b + 1) / 2;
    if (y < h * .82) found.push({ x, y, size: Math.sqrt(n), quality });
  }
  return found.sort((a, b) => b.quality - a.quality).slice(0, 18);
}

// A backlit ball can be nearly black against the sky. Look for a short
// horizontal dark chord with a bright outer arc. The lower edge can be
// occluded by hands. Reject background features by testing the same arc
// at the camera-compensated position in the preceding frame.
function silhouettes(curr, prev, w, h, dx, dy) {
  let best = null;
  for (let y = 4; y < h * .4; y += 2) {
    const row = y * w;
    for (let x = 4; x < w - 4; x++) {
      if (curr[row + x] >= 135 || curr[row + x - 1] < 160) continue;
      const left = x;
      while (x < w && curr[row + x] < 135) x++;
      const d = x - left;
      if (d < 6 || d > 42 || x >= w - 2) continue;
      const cx = Math.floor((left + x) / 2), i = row + cx;
      const outer = Math.round(.68 * d), inner = Math.round(.35 * d);
      if (y <= outer || cx < outer || cx >= w - outer) continue;
      const light = Math.min(curr[i + outer], curr[i - outer], curr[i - outer * w]);
      const dark = Math.max(curr[i], curr[i - inner * w], curr[i + inner], curr[i - inner]);
      if (light < 194 || light - dark < 70 || curr[i + inner * w] > 155) continue;
      const k = Math.round(d * .47);
      if (Math.min(curr[i - k * w - k], curr[i - k * w + k]) < 145) continue;
      const old = i - dx - dy * w;
      if (cx - dx <= outer || cx - dx >= w - outer || y - dy <= outer || y - dy >= h - outer) continue;
      let change = 0;
      for (const j of [-inner, inner, -inner * w, inner * w, 0])
        change += Math.abs(curr[i + j] - prev[old + j]);
      // Reward attached hands and wrists more than a ball by itself.
      let contact = 0;
      for (let row = outer; row <= d; row++) {
        for (let u = -inner; u <= inner; u++) {
          if (curr[i + row * w + u] < light - 38) contact++;
        }
      }
      const grip = unit(contact / ((d - outer + 1) * (inner * 2 + 1) * .45));
      const quality = unit((light - dark) / 130) * unit((change - 6) / 60) * (.27 + .73 * grip);
      if (quality > (best?.quality ?? .1)) best = { quality, x: cx, y, size: d };
    }
  }
  return best;
}

// A three-frame track in camera-stabilized coordinates avoids mistaking a
// vertical pan or a rapid horizontal pass for a player's release.
function rising(a, b, c, h) {
  if (!a || !c || b.cut || c.cut || c.time - a.time > .32) return null;
  let best = null;
  for (const q of b.balls) {
    // If the middle component is present on either side in the same place,
    // it is likely a jersey, seat or advertising rather than a moving ball.
    if (a.balls.some(p => Math.abs(p.x + b.dx - q.x) < 1.3 && Math.abs(p.y + b.dy - q.y) < 1.3) ||
        c.balls.some(r => Math.abs(r.x - c.dx - q.x) < 1.3 && Math.abs(r.y - c.dy - q.y) < 1.3)) continue;
    for (const p of a.balls) {
      const up = p.y + b.dy - q.y, vx = q.x - p.x - b.dx;
      if (up < 1 || up > 30 || Math.abs(vx) > 25) continue;
      for (const r of c.balls) {
        const next = q.y + c.dy - r.y;
        if (next < 0 || next > 30) continue;
        const min = Math.min(p.size, q.size, r.size);
        const max = Math.max(p.size, q.size, r.size);
        if (min / max < .48) continue;
        const error = Math.hypot(r.x - q.x - c.dx - vx, next - up);
        const scale = 2 + .55 * max + .35 * up;
        const speed = (next + up) / (c.time - a.time);
        const traffic = (a.balls.length + b.balls.length + c.balls.length) / 3;
        const score = unit(14 / traffic) * Math.cbrt(p.quality * q.quality * r.quality)
          * unit((speed - 9) / 55) * unit((.72 - q.y / h) / .34)
          * unit(1 - error / scale);
        if (score > (best?.score ?? 0)) best = { score, x: q.x, y: q.y };
      }
    }
  }
  return best;
}

// Score local residual motion over overlapping neighborhoods. Down-weight
// scene changes, full-frame shaking, scoreboards, and feet near the baseline.
function movement(prev, curr, w, h) {
  const { dx, dy } = camera(prev, curr, w, h);
  const cols = Math.ceil(w / tile), rows = Math.ceil(h / tile);
  const cells = new Float32Array(cols * rows);
  let total = 0, changed = 0;
  for (let y = Math.max(1, dy); y < Math.min(h - 1, h + dy); y++) {
    const row = Math.floor(y / tile) * cols;
    for (let x = Math.max(1, dx); x < Math.min(w - 1, w + dx); x++) {
      const i = y * w + x;
      const d = Math.abs(curr[i] - prev[i - dy * w - dx]);
      const m = Math.min(1, Math.max(0, (d - 13) / 50));
      cells[row + Math.floor(x / tile)] += m;
      total += m;
      if (d > 20) changed++;
    }
  }
  const count = (w - Math.abs(dx)) * (h - Math.abs(dy));
  const share = changed / count;
  let motion = 0, x = .5, y = .5;
  for (let j = 1; j < rows - 1; j++) {
    for (let i = 1; i < cols - 1; i++) {
      let sum = 0;
      for (let k = j - 1; k <= j + 1; k++) {
        const p = k * cols + i;
        sum += cells[p - 1] + cells[p] + cells[p + 1];
      }
      const cx = (i + .5) * tile / w, cy = (j + .5) * tile / h;
      const local = sum / (9 * tile * tile) - total / count;
      const bias = 1 - 1.65 * (cx - .5) ** 2 - 2 * (cy - .39) ** 2;
      if (local * bias > motion) { motion = local * bias; x = cx; y = cy; }
    }
  }
  const stability = 1 / (1 + 10 * share ** 2 + (dx * dx + dy * dy) / 220);
  return { x, y, dx, dy, motion: motion * stability, cut: share > .44 };
}

// Retain only a pair of pixel buffers and compact descriptors for the clip.
export class MomentFinder {
  constructor(w, h) {
    this.w = w; this.h = h;
    this.frames = [];
    this.mask = new Uint8Array(w * h);
    this.queue = new Uint32Array(w * h);
    this.curr = new Uint8Array(w * h);
    this.prev = new Uint8Array(w * h);
  }
  add(time, rgba) {
    const { w, h, curr, prev, mask, queue, frames } = this;
    if (time <= frames.at(-1)?.time) return;
    for (let y = 1; y < h - 1; y++) {
      for (let i = y * w + 1; i < (y + 1) * w - 1; i++) {
        const p = i * 4, r = rgba[p], g = rgba[p + 1], b = rgba[p + 2];
        curr[i] = (77 * r + 150 * g + 29 * b) >> 8;
        if (r > 55 && r - g >= 24 && r - b >= 17 && b < g + 19)
          mask[i] = Math.min(127, r - g);
      }
    }
    const activity = movement(frames.length ? prev : curr, curr, w, h);
    const balls = components(mask, queue, w, h);
    const dark = silhouettes(curr, prev, w, h, activity.dx, activity.dy);
    frames.push({ ...activity, balls, time, dark });
    this.curr = prev; this.prev = curr;
  }
  moments(duration) {
    const { frames, w, h } = this;
    const choices = [];
    const margin = Math.min(.52, duration * .16);
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i], { time } = f;
      if (time < margin || time > duration - margin || f.cut) continue;
      let support = 0, weight = 0, closeCut = false;
      for (let j = Math.max(0, i - 6); j <= Math.min(frames.length - 1, i + 6); j++) {
        const d = Math.abs(frames[j].time - time);
        if (frames[j].cut && d < .32) closeCut = true;
        const k = unit(1 - d / .26);
        support += k * frames[j].motion;
        weight += k;
      }
      if (closeCut) continue;
      let ball = rising(frames[i - 1], f, frames[i + 1], h);
      if (f.dark) {
        const friends = frames.slice(Math.max(0, i - 2), i + 3).filter(g =>
          g.dark && Math.hypot(g.dark.x - f.dark.x, g.dark.y - f.dark.y) < f.dark.size * 1.75 &&
          Math.abs(g.dark.size - f.dark.size) < f.dark.size * .35);
        const score = f.dark.quality * unit((friends.length - 1) / 2)
          * unit((f.dark.y / h - .06) / .1) * unit((.4 - f.dark.y / h) / .13);
        if (score > (ball?.score ?? 0)) ball = { score, x: f.dark.x, y: f.dark.y };
      }
      const focus = (ball?.score ?? 0) > .06;
      const x = focus ? .8 * ball.x / w + .2 * f.x : f.x;
      const y = focus ? .7 * ball.y / h + .3 * f.y : f.y;
      const score = (.25 * f.motion + .75 * support / weight + .5 * (ball?.score ?? 0))
        * (.78 + .22 * unit((time - margin) / .85))
        * (.8 + .2 * unit((duration - margin - time) / .5));
      if (score > .001) choices.push({ time, x, y, score });
    }
    choices.sort((a, b) => b.score - a.score);
    const moments = [], spacing = Math.max(.87, Math.min(4, duration / 4.5));
    for (const f of choices) {
      if (moments.every(p => Math.abs(p.time - f.time) >= spacing)) moments.push(f);
      if (moments.length === 3) break;
    }
    if (!moments.length) moments.push({ time: duration / 2, x: .5, y: .5, score: 0 });
    return moments;
  }
}

function canvas(w, h) {
  const el = document.createElement('canvas');
  el.width = w; el.height = h;
  return el;
}

export async function analyze(file, { signal, onMetadata, allowNative = false, onProgress = () => {} } = {}) {
  signal?.throwIfAborted();
  if (!file?.size) throw new Error('视频文件为空，请先将原片下载到设备，再重新选择。');
  const input = new Input({ source: fileSource(file, signal), formats: ALL_FORMATS });
  // Disposing the source releases pending reads even before the first frame.
  const cancel = () => input.dispose();
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    onProgress(0);
    signal?.throwIfAborted();
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error('没有找到视频轨道。请选择含有画面的录像。');
    const codec = await track.getCodec();
    const compatible = allowNative && (codec === 'avc' || codec === 'hevc');
    if (!compatible && !await track.canDecode().catch(() => false)) {
      if (codec === 'hevc')
        throw new Error('此浏览器无法解码 HEVC（H.265）视频。请用新版 Safari 打开，或先转为 H.264 编码的 MP4。');
      throw new Error('浏览器无法分析这段视频，请试试 H.264 编码的 MP4。');
    }
    const origin = await track.getFirstTimestamp();
    const duration = await track.computeDuration() - origin;
    if (!(duration > 0 && Number.isFinite(duration))) throw new Error('无法读取视频时长。');
    if (duration > 90.08) throw new Error('请选择 90 秒以内的篮球视频。');
    const { packetCount, averagePacketRate } = await track.computePacketStats(120);
    if (!packetCount) throw new Error('视频轨道中没有可读取的画面。请重新选择原片。');
    const fps = averagePacketRate > 0 && Number.isFinite(averagePacketRate) ? averagePacketRate : 30;
    // Display dimensions include phone rotation and pixel aspect ratio.
    const width = await track.getDisplayWidth(), height = await track.getDisplayHeight();
    if (![width, height].every(n => Number.isFinite(n) && n > 0)) throw new Error('无法读取视频尺寸。请重新选择原片。');
    signal?.throwIfAborted();
    onMetadata?.({ width, height, duration, fps });
    signal?.throwIfAborted();
    const info = {width, height, duration, fps, codec};
    const scan = (signal, report) => decodeMoments(track, origin, info, signal, report);
    if (!compatible) return {...info, ...await scan(signal, onProgress)};
    const analysis = await tryCodec(async (local, heartbeat) => {
      if (!await track.canDecode()) return null;
      local.throwIfAborted();
      return scan(local, value => { heartbeat(); onProgress(value); });
    }, signal);
    if (analysis) return {...info, ...analysis};
    // The container is valid. A missing or stalled decoder must not discard it.
    return {...info, native: true, thumbnails: [],
      moments: [{time: duration / 2, x: .5, y: .5, score: 0}]};
  } catch (error) {
    signal?.throwIfAborted();
    if (['NotReadableError', 'NotFoundError', 'NotAllowedError', 'SecurityError'].includes(error.name) ||
        error.message?.includes('Blob reader stopped'))
      throw new Error('无法读取视频文件。请先把原片完整下载到设备，再从本地文件中选择。', { cause: error });
    if (error.name === 'UnsupportedInputFormatError')
      throw new Error('无法识别视频格式。请选择完整的 MP4 或 MOV 文件。', { cause: error });
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancel);
    input.dispose();
  }
}

// Bound inactivity, never total clip length. Some WebViews expose WebCodecs
// but never settle their support probe or return a decoded frame.
export async function tryCodec(work, signal, idle = 6000) {
  signal?.throwIfAborted();
  const local = new AbortController();
  const cancel = () => local.abort();
  signal?.addEventListener('abort', cancel, {once:true});
  let timer;
  const heartbeat = () => {
    clearTimeout(timer);
    timer = setTimeout(cancel, idle);
  };
  try {
    const stopped = new Promise(resolve => {
      local.signal.addEventListener('abort', () => resolve(null), {once:true});
    });
    heartbeat();
    return await Promise.race([stopped, work(local.signal, heartbeat)]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    signal?.throwIfAborted();
  }
}

async function decodeMoments(track, origin, {width, height, duration, fps}, signal, onProgress) {
  const scale = 256 / Math.max(width, height);
  const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
  const ctx = canvas(w, h).getContext('2d', { alpha: false, willReadFrequently: true });
  const finder = new MomentFinder(w, h), thumbnails = [];
  const count = Math.max(12, Math.min(1080, Math.ceil(duration * Math.min(fps, 15))));
  const times = Array.from({ length: count }, (_, i) => origin + duration * i / count);
  let index = 0, lastYield = performance.now();
  for await (const frame of new VideoSampleSink(track).samplesAtTimestamps(times)) {
    try {
      signal?.throwIfAborted();
      if (frame) {
        frame.draw(ctx, 0, 0, w, h);
        finder.add(Math.max(0, frame.timestamp - origin), ctx.getImageData(0, 0, w, h).data);
        if (index >= Math.floor((thumbnails.length + .5) * count / 12)) {
          const still = canvas(w, h);
          still.getContext('2d').drawImage(ctx.canvas, 0, 0);
          thumbnails.push(still);
        }
      }
    } finally {
      frame?.close();
    }
    index++;
    if (performance.now() - lastYield > 45) {
      onProgress(index / count);
      await new Promise(resolve => setTimeout(resolve, 0));
      lastYield = performance.now();
    }
  }
  signal?.throwIfAborted();
  if (!finder.frames.length) throw new Error('无法读取视频画面。');
  const moments = finder.moments(duration);
  onProgress(1);
  return { moments, thumbnails };
}
