import { makePlan } from './plan.mjs';

const $ = id => document.getElementById(id);
const video = $('source'), player = $('stagePlay'), progress = $('progress');
const limit = (v, max) => Math.max(0, Math.min(max, v));
const pad = v => String(v).padStart(2, '0');
const clock = (t, precise = false) => {
  const n = Math.round(t * 100);
  return pad(Math.floor(n / 6000)) + ':' + pad(Math.floor(n / 100) % 60) + (precise ? '.' + pad(n % 100) : '');
};
function fill(el) {
  el.style.setProperty('--fill', (100 * el.valueAsNumber / Number(el.max)) + '%');
}
function icon(button, value, title) {
  button.querySelector('use').setAttribute('href', '#' + value);
  button.setAttribute('aria-label', title);
  button.title = title;
}
let clip, plan, current = 0, playing = false, speed = .4, selected;
let pending, resultURL, animation, lastTick, manual = false;
video.playsInline = true;
video.muted = true;
video.preservesPitch = false;

function stop() {
  playing = false;
  video.pause();
  cancelAnimationFrame(animation);
  player.classList.remove('playing');
  player.setAttribute('aria-label', '播放');
  icon($('toggle'), 'play', '播放（空格）');
}
function enterFrame(t, seek = true) {
  current = limit(t, plan.duration);
  const point = plan.at(current);
  if (seek || (playing && !point.rate && !video.paused)) {
    video.pause();
    video.currentTime = Math.min(point.time, clip.duration - .0001);
  }
  video.style.transformOrigin = (100 * point.x) + '% ' + (100 * point.y) + '%';
  video.style.transform = 'scale(' + point.zoom + ')';
  $('speedTag').hidden = point.rate > .985;
  $('speedTag').classList.toggle('freeze', !point.rate);
  $('speedTag').textContent = point.rate ? Number(point.rate.toFixed(2)) + '×' : '定格';
  progress.value = current;
  fill(progress);
  $('elapsed').textContent = clock(current, true);
  return point;
}
function loop(now) {
  if (!playing) return;
  const elapsed = Math.max(0, (now - lastTick) / 1000);
  lastTick = now;
  // The video element supplies live audio. Wait for actual seeks and buffer
  // fills instead of skipping ahead while decoding a large phone recording.
  if (video.seeking || video.readyState < 2) {
    animation = requestAnimationFrame(loop);
    return;
  }
  const p = enterFrame(current + Math.min(.12, elapsed), false);
  if (current >= plan.duration) {
    stop();
    return;
  }
  if (p.rate > 0) {
    if (Math.abs(video.currentTime - p.time) > .105) video.currentTime = p.time;
    if (Math.abs(video.playbackRate - p.rate) > .015) video.playbackRate = p.rate;
    if (video.paused && !video.ended) {
      video.play().catch(err => {
        if (err.name === 'AbortError' || !playing) return;
        if (!video.muted) {
          video.muted = true;
          volumeUI();
        } else stop();
      });
    }
  }
  animation = requestAnimationFrame(loop);
}
function start(t) {
  stop();
  manual = false;
  enterFrame(t);
  playing = true;
  player.classList.remove('scrubbing');
  player.classList.add('playing');
  player.setAttribute('aria-label', '暂停');
  icon($('toggle'), 'pause', '暂停（空格）');
  lastTick = performance.now();
  animation = requestAnimationFrame(loop);
}
function preview() {
  start(Math.max(0, plan.start - 1.55));
  if ($('stage').getBoundingClientRect().top < 0) $('stage').scrollIntoView({block:'center'});
}
function toggle() {
  if (playing) stop();
  else if (manual) preview();
  else start(current + .015 >= plan.duration ? 0 : current);
}
function volumeUI() {
  icon($('volume'), video.muted ? 'muted' : 'sound', video.muted ? '打开预览原声' : '静音预览');
}
function fit() {
  if (!clip) return;
  const box = $('stage');
  const scale = Math.min(box.clientWidth / clip.width, box.clientHeight / clip.height);
  $('surface').style.width = clip.width * scale + 'px';
  $('surface').style.height = clip.height * scale + 'px';
}
new ResizeObserver(fit).observe($('stage'));
function update() {
  stop();
  const hold = $('hold').valueAsNumber;
  $('holdValue').textContent = hold.toFixed(1) + ' 秒';
  fill($('hold'));
  const {duration} = clip;
  plan = makePlan(duration, { ...selected, speed, hold, push: $('zoom').checked });
  progress.max = plan.duration;
  $('total').textContent = clock(plan.duration, true);
  $('point').value = selected.time;
  $('marker').style.left = (100 * selected.time / duration) + '%';
  $('slowZone').style.left = (100 * plan.start / duration) + '%';
  $('slowZone').style.width = (100 * (plan.end - plan.start) / duration) + '%';
  $('moment').textContent = clock(selected.time, true);
  $('point').setAttribute('aria-valuetext', $('moment').textContent);
  for (const b of $('speeds').children) b.setAttribute('aria-pressed', Number(b.dataset.rate) === speed);
  for (const [i,b] of Array.from($('moments').children).entries())
    b.setAttribute('aria-pressed', Math.abs(clip.moments[i].time - selected.time) < .001);
  manual = true;
  player.classList.add('scrubbing');
  enterFrame(plan.freeze + hold * .5);
}
function setPoint(t) {
  const time = limit(t, clip.duration - Math.min(.002, .25 / clip.fps));
  const near = clip.moments.reduce((a,b) => Math.abs(b.time-time) < Math.abs(a.time-time) ? b : a);
  selected = Math.abs(near.time - time) < .6 ? {...near, time} : {time};
  update();
}
function step(dir) {
  setPoint(selected.time + dir / clip.fps);
}
function reset() {
  selected = clip.moments[0];
  $('hold').value = .8;
  $('zoom').checked = true;
  $('audio').checked = true;
  speed = .4;
  update();
}
function edit(data) {
  if (clip) URL.revokeObjectURL(clip.url);
  clip = data;
  $('stage').classList.toggle('portrait', clip.height > clip.width);
  video.src = clip.url;
  video.muted = true;
  volumeUI();
  $('home').hidden = true;
  $('editor').hidden = false;
  $('filename').textContent = clip.file.name;
  $('meta').textContent = clip.width + ' × ' + clip.height + ' · ' + Math.round(clip.fps) + ' fps';
  $('thumbs').replaceChildren(...clip.thumbnails);
  $('point').max = clip.duration;
  $('originalEnd').textContent = clock(clip.duration, true);
  $('moments').replaceChildren(...clip.moments.map(p => {
    const b = document.createElement('button');
    b.textContent = clock(p.time, true);
    b.addEventListener('click', () => {selected = p; update()});
    return b;
  }));
  $('alternatives').hidden = clip.moments[0].score === 0;
  fit();
  reset();
  window.scrollTo(0, 0);
  if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) preview();
}
function fail(message) {
  $('message').textContent = message;
  $('error').showModal();
}
async function job(title, work) {
  if (pending) return;
  stop();
  const controller = new AbortController();
  pending = controller;
  const {signal} = controller;
  const onProgress = v => {
    if (signal.aborted) return;
    $('bar').value = v;
    $('percent').textContent = Math.round(100 * v) + '%';
  };
  $('job').textContent = title;
  $('bar').removeAttribute('value');
  $('percent').textContent = '';
  $('busy').showModal();
  try {
    const value = await work({signal, onProgress});
    if (!signal.aborted) return value;
  } catch (e) {
    if (signal.aborted) return;
    if (!/[\u4e00-\u9fff]/.test(e.message)) console.error(e);
    $('busy').close();
    fail(/[\u4e00-\u9fff]/.test(e.message) ? e.message : '浏览器无法处理这段视频。请用新版 Chrome 或 Safari，选择 H.264 编码的 MP4 再试。');
  } finally {
    if (controller === pending) {
      pending = null;
      $('busy').close();
    }
  }
}
function inspect(url, signal) {
  return new Promise((resolve,reject) => {
    const el = document.createElement('video');
    const cancel = () => done(null, signal.reason);
    const timer = setTimeout(() => done(null, new Error('读取视频超时，请换一段视频重试。')), 15000);
    function done(value, err) {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      el.onloadedmetadata = el.onerror = null;
      el.removeAttribute('src');
      el.load();
      if (err) reject(err);
      else resolve(value);
    }
    signal.addEventListener('abort', cancel, {once:true});
    el.preload = 'metadata';
    el.onloadedmetadata = () => done({width:el.videoWidth,height:el.videoHeight,duration:el.duration});
    el.onerror = () => done(null, new Error('无法播放这个文件，请选择 H.264 编码的 MP4 视频。'));
    el.src = url;
  });
}
async function loadClip(file) {
  if (pending) return;
  const demo = !file;
  let url;
  const data = await job(demo ? '正在载入样片' : '正在寻找精彩瞬间', async ({signal, onProgress}) => {
    if (!window.VideoDecoder || !window.VideoEncoder)
      throw new Error('此浏览器不支持本地视频编解码，请在新版 Chrome、Edge 或 Safari 中打开。');
    if (demo) {
      const response = await fetch('./assets/play.mp4', {signal});
      if (!response.ok) throw new Error('暂时无法载入样片。请重试，或直接选择自己的视频。');
      const reader = response.body?.getReader();
      const size = Number(response.headers.get('content-length'));
      const chunks = [];
      if (reader) {
        let received = 0;
        while (true) {
          const {done, value} = await reader.read();
          if (done) break;
          chunks.push(value);
          received += value.byteLength;
          if (size) onProgress(.75 * Math.min(1, received / size));
        }
      } else chunks.push(await response.blob());
      signal.throwIfAborted();
      file = new File(chunks, '街球扣篮.mp4', {type:'video/mp4'});
      onProgress(.75);
      $('job').textContent = '正在寻找精彩瞬间';
    }
    signal.throwIfAborted();
    url = URL.createObjectURL(file);
    const info = await inspect(url, signal);
    if (!info.width || !info.height || info.duration <= 0)
      throw new Error('没有找到可播放的视频画面。请重新选择文件。');
    if (Number.isFinite(info.duration) && info.duration > 90.08)
      throw new Error('请选择 90 秒以内的片段。建议先把想慢放的回合单独剪出来。');
    const {analyze} = await import('./analyze.mjs');
    const result = await analyze(file, {signal, onProgress: v => onProgress(demo ? .75 + .25 * v : v)});
    if (result.duration > 90.08) throw new Error('请选择 90 秒以内的篮球视频。');
    return {file, url, ...info, ...result};
  });
  if (data) edit(data);
  else if (url) URL.revokeObjectURL(url);
}
async function save() {
  const sound = $('audio').checked;
  const result = await job('正在导出 MP4', async opts => {
    const {render} = await import('./export.mjs');
    return render(clip.file, plan, {...opts, sound});
  });
  if (!result) return;
  resultURL = URL.createObjectURL(result.blob);
  $('movie').src = resultURL;
  $('downloadLink').href = resultURL;
  $('downloadLink').download = clip.file.name.replace(/\.[^.]+$/, '') + '-Hangtime.mp4';
  $('details').textContent = 'MP4 · ' + clock(plan.duration, true) + ' · ' + (result.blob.size / 1048576).toFixed(1) +
      ' MB' + (sound && !result.hasAudio ? ' · 无声（原片无音轨或浏览器不支持音频转换）' : sound ? ' · 含原声' : ' · 已静音');
  $('result').showModal();
}
$('result').onclose = () => {
  $('movie').pause();
  $('movie').removeAttribute('src');
  $('movie').load();
  $('downloadLink').removeAttribute('href');
  URL.revokeObjectURL(resultURL);
};
$('help').onclick = () => {stop(); $('guide').showModal()};
for (const b of document.querySelectorAll('.dismiss')) b.onclick = () => b.closest('dialog').close();
function cancelJob() {
  pending?.abort();
  pending = null;
  $('busy').close();
}
$('cancel').onclick = cancelJob;
$('busy').oncancel = cancelJob;
$('choose').onclick = $('change').onclick = () => {stop(); $('file').click()};
$('file').onchange = e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) loadClip(file);
};
$('demo').onclick = () => loadClip();
$('toggle').onclick = player.onclick = toggle;
$('preview').onclick = preview;
$('export').onclick = save;
$('reset').onclick = reset;
$('volume').onclick = () => {video.muted = !video.muted; volumeUI()};
$('audio').onchange = () => {video.muted = !$('audio').checked; volumeUI()};
$('mark').onclick = () => setPoint(plan.at(current).time);
$('prevFrame').onclick = () => step(-1);
$('nextFrame').onclick = () => step(1);
$('point').oninput = e => setPoint(e.target.valueAsNumber);
$('speeds').onclick = e => {
  if (!e.target.dataset.rate) return;
  speed = Number(e.target.dataset.rate);
  update();
};
$('hold').oninput = $('zoom').onchange = update;
progress.oninput = () => {
  manual = false;
  stop();
  player.classList.add('scrubbing');
  enterFrame(progress.valueAsNumber);
};
window.addEventListener('keydown', e => {
  if (!clip || document.querySelector('dialog[open]') || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.code === 'Space' && !e.target.closest('a,input[type=checkbox],button:focus-visible')) {
    e.preventDefault();
    toggle();
  }
  if (e.target === $('hold') || e.target === progress) return;
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();
    step(e.key === 'ArrowLeft' ? -1 : 1);
  }
});
document.addEventListener('visibilitychange', () => { if (document.hidden) stop() });
window.addEventListener('dragover', e => {
  e.preventDefault();
  if (!pending && !document.querySelector('dialog[open]') && e.dataTransfer.types.includes('Files')) $('drop').hidden = false;
});
window.addEventListener('dragleave', e => {if (!e.relatedTarget) $('drop').hidden = true});
window.addEventListener('drop', e => {
  e.preventDefault();
  $('drop').hidden = true;
  if (!document.querySelector('dialog[open]') && e.dataTransfer.files.length) loadClip(e.dataTransfer.files[0]);
});
