// Durations in seconds. Speed ramps are linear in *output* time, so integrating
// them gives an exact, continuous source clock for preview, video and audio.
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const smooth = v => (v = clamp(v, 0, 1), v * v * (3 - 2 * v));

export function makePlan(length, {time, x = .5, y = .5, speed = .4, hold = .8, push = true}) {
  if (!(length > 0 && speed > 0 && speed <= 1 && hold >= 0)) throw new RangeError('无效的剪辑参数');
  const peak = clamp(time, 0, length);
  const before = Math.min(peak, .85);
  const after = Math.min(length - peak, .65);
  const start = peak - before;
  const end = peak + after;
  const segments = [];
  let duration = 0, source = 0;
  function part(distance, from, to = from, seconds = 2 * distance / (from + to)) {
    if (seconds <= 0) return;
    segments.push({at: duration, source, from, to, seconds});
    duration += seconds;
    source += distance;
  }
  const a = Math.min(before * .55, .38), b = Math.min(after * .55, .34);
  part(start, 1);
  part(a, 1, speed);
  part(before - a, speed);
  const freeze = duration;
  part(0, 0, 0, hold);
  const resume = duration;
  part(after - b, speed);
  part(b, speed, 1);
  const exit = duration;
  part(length - end, 1);

  function at(out) {
    const t = clamp(out, 0, duration);
    let s = segments[0];
    for (const next of segments) {
      if (t < next.at) break;
      s = next;
    }
    const dt = t - s.at;
    const rate = s.from + (s.to - s.from) * dt / s.seconds;
    const time = rate === 0 ? peak : clamp(s.source + dt * (s.from + rate) / 2, 0, length);
    // Keep the camera moving gently while the subject hangs in the air.
    const grow = smooth((t - start) / (freeze - start || 1));
    const drift = smooth((t - freeze) / (hold || .001));
    const settle = smooth((t - resume) / (exit - resume || 1));
    const zoom = push ? 1 + (.085 * (before ? grow : 1) + (hold ? .04 * drift : 0)) * (1 - settle) : 1;
    return {time, rate, zoom, x, y};
  }
  return {duration, freeze, resume, start, end, exit, at};
}
