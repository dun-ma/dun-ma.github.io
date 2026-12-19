import { makePlan } from './plan.mjs';

const wechat = /MicroMessenger/i.test(navigator.userAgent);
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
let frameMode = false, frameJob, waitTimer, shareable;
const frames = $('frames');

function cancelFrames() {
  frameJob?.abort();
  frameJob = null;
}
function cancelWait() {
  clearTimeout(waitTimer);
  waitTimer = null;
}
function watchPreview() {
  if (waitTimer || frameMode || !clip) return;
  // This timer switches renderers. It never blocks import or discards a clip.
  waitTimer = setTimeout(() => {
    waitTimer = null;
    if (video.readyState < 2 || video.seeking || video.error) useFrames();
  }, 2500);
}
function useFrames() {
  if (!clip || frameMode) return;
  cancelWait();
  if (clip.native) {
    stop();
    $('previewNote').hidden = false;
    $('previewNote').textContent = '播放器没有响应。可在时间轴手动选点并导出，或点右上角「…」在系统浏览器中打开。';
    return;
  }
  frameMode = true;
  cancelAnimationFrame(animation);
  video.pause();
  video.removeAttribute('src');
  video.load();
  video.hidden = true;
  frames.hidden = false;
  const scale = Math.min(1, 960 / Math.max(clip.width, clip.height));
  frames.width = Math.max(1, Math.round(clip.width * scale));
  frames.height = Math.max(1, Math.round(clip.height * scale));
  $('volume').hidden = true;
  $('previewNote').textContent = '已切换到静音预览，导出原声不受影响。';
  $('previewNote').hidden = false;
  drawFrames(playing);
}
async function drawFrames(animate) {
  cancelFrames();
  const controller = new AbortController();
  frameJob = controller;
  const {signal} = controller;
  try {
    // Coalesce successive slider moves instead of opening a decoder for each.
    if (!animate) await new Promise(resolve => setTimeout(resolve, 60));
    signal.throwIfAborted();
    const {previewFrames} = await import('./preview.mjs?v=wx4');
    signal.throwIfAborted();
    await previewFrames(clip, frames, plan, current, animate, signal, t => enterFrame(t, false));
    if (!signal.aborted && animate) {
      enterFrame(plan.duration, false);
      stop();
    }
  } catch (err) {
    if (signal.aborted) return;
    stop();
    $('previewNote').textContent = '当前浏览器无法实时预览。仍可根据缩略图选点并导出 MP4，或在 Safari 中打开。';
  }
}
video.addEventListener('error', () => { if (video.hasAttribute('src')) useFrames() });
video.addEventListener('loadedmetadata', () => {
  if (!frameMode && plan && video.readyState >= 1)
    video.currentTime = Math.min(plan.at(current).time, clip.duration - .0001);
});
for (const name of ['loadeddata','seeked','canplay']) {
  video.addEventListener(name, () => {
    if (video.readyState >= 2 && !video.seeking) cancelWait();
  });
}
video.playsInline = true;
video.muted = true;
video.preservesPitch = false;

function stop() {
  playing = false;
  cancelFrames();
  video.pause();
  cancelAnimationFrame(animation);
  player.classList.remove('playing');
  player.setAttribute('aria-label', '播放');
  icon($('toggle'), 'play', '播放（空格）');
}
function enterFrame(t, seek = true) {
  current = limit(t, plan.duration);
  const point = plan.at(current);
  if (frameMode) {
    if (seek && !playing) drawFrames(false);
  } else if (seek || (playing && !point.rate && !video.paused)) {
    video.pause();
    if (video.readyState >= 1) video.currentTime = Math.min(point.time, clip.duration - .0001);
    watchPreview();
  }
  const surface = frameMode ? frames : video;
  surface.style.transformOrigin = (100 * point.x) + '% ' + (100 * point.y) + '%';
  surface.style.transform = 'scale(' + point.zoom + ')';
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
    watchPreview();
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
        } else useFrames();
      });
    }
  }
  animation = requestAnimationFrame(loop);
}
function start(t) {
  stop();
  manual = false;
  playing = true;
  enterFrame(t);
  player.classList.remove('scrubbing');
  player.classList.add('playing');
  player.setAttribute('aria-label', '暂停');
  icon($('toggle'), 'pause', '暂停（空格）');
  if (frameMode) {
    drawFrames(true);
    return;
  }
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
  $('zoom').checked = !clip.remux;
  $('audio').checked = !$('audio').disabled;
  speed = .4;
  update();
}
function edit(data) {
  cancelWait();
  cancelFrames();
  frameMode = false;
  frames.hidden = true;
  video.hidden = false;
  $('volume').hidden = false;
  $('previewNote').hidden = true;
  $('modeNote').hidden = !data.remux && !data.native;
  $('modeNote').textContent = [
    data.remux && '兼容模式保留慢放和定格，不推近镜头。',
    data.native && !data.thumbnails.length && '拖动橙线手动选择定格时间。',
    data.remux && (!window.AudioEncoder || !window.AudioDecoder) && '当前环境只能导出无声视频。'
  ].filter(Boolean).join('');
  $('zoom').disabled = !!data.remux;
  $('audio').disabled = !!(data.remux && (!window.AudioEncoder || !window.AudioDecoder));
  if (clip?.url) URL.revokeObjectURL(clip.url);
  clip = data;
  $('stage').classList.toggle('portrait', clip.height > clip.width);
  video.muted = true;
  volumeUI();
  $('home').hidden = true;
  $('editor').hidden = false;
  // The only HTML video element used at import is the visible, inline player.
  // Neither metadata parsing nor exporting depends on its events.
  if (clip.url) {
    try {
      video.src = clip.url;
      video.load();
    } catch {
      URL.revokeObjectURL(clip.url);
      clip.url = null;
    }
  }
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
  if (!clip.url) useFrames();
  window.scrollTo(0, 0);
  if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) preview();
}
function fail(message) {
  $('message').textContent = message;
  $('recovery').hidden = !wechat;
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
  $('readHint').hidden = true;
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
async function loadClip(file) {
  if (pending) return;
  const demo = !file;
  const data = await job(demo ? '正在载入样片' : '正在读取视频', async ({signal, onProgress}) => {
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
      $('job').textContent = '正在读取视频';
    }
    signal.throwIfAborted();
    const hint = setTimeout(() => {
      if (!signal.aborted) $('readHint').hidden = false;
    }, 8000);
    try {
      const {analyze, MomentFinder, tryCodec} = await import('./analyze.mjs?v=wx4');
      signal.throwIfAborted();
      const report = v => onProgress(demo ? .75 + .25 * v : v);
      const result = await analyze(file, {
        allowNative: true,
        signal,
        onMetadata() {
          clearTimeout(hint);
          if (signal.aborted) return;
          $('readHint').hidden = true;
          $('job').textContent = '正在寻找精彩瞬间';
        },
        onProgress: report,
      });
      signal.throwIfAborted();
      if (result.native) {
        const {samplePlayer} = await import('./native.mjs');
        signal.throwIfAborted();
        $('job').textContent = '正在切换到兼容模式';
        report(0);
        await samplePlayer(file, result, MomentFinder, $('samplePlayer'), signal, report);
        signal.throwIfAborted();
      }
      const canCopy = ['avc','hevc'].includes(result.codec);
      let remux = result.native || !window.VideoEncoder;
      if (!remux && wechat && canCopy) {
        const {canEncodeVideo} = await import('./vendor/mediabunny.min.mjs');
        remux = !await tryCodec(() => canEncodeVideo('avc', {width:1280, height:720, bitrate:4000000, frameRate:30}), signal, 3000);
      }
      if (remux && !canCopy)
        throw new Error('当前浏览器只能直接处理 H.264 或 HEVC 视频。请换用相册原片或系统浏览器。');
      return {file, ...result, remux};
    } finally {
      clearTimeout(hint);
    }
  });
  if (data) {
    try { data.url = URL.createObjectURL(data.file); } catch { data.url = null; }
    edit(data);
  }
}
async function save() {
  const sound = $('audio').checked;
  const result = await job('正在导出 MP4', async opts => {
    if (clip.remux) {
      const {remux} = await import('./remux.mjs');
      return remux(clip.file, plan, {...opts, sound});
    }
    const {render} = await import('./export.mjs?v=wx4');
    return render(clip.file, plan, {...opts, sound});
  });
  if (!result) return;
  resultURL = URL.createObjectURL(result.blob);
  $('movie').src = resultURL;
  $('downloadLink').href = resultURL;
  $('downloadLink').download = clip.file.name.replace(/\.[^.]+$/, '') + '-Hangtime.mp4';
  $('details').textContent = 'MP4 · ' + clock(plan.duration, true) + ' · ' + (result.blob.size / 1048576).toFixed(1) +
      ' MB' + (sound && !result.hasAudio ? ' · 无声（原片无音轨或浏览器不支持音频转换）' : sound ? ' · 含原声' : ' · 已静音');
  $('shareFile').hidden = true;
  if (navigator.share && navigator.canShare) {
    try {
      shareable = new File([result.blob], $('downloadLink').download, {type:'video/mp4'});
      $('shareFile').hidden = !navigator.canShare({files:[shareable]});
    } catch { shareable = null; }
  }
  $('result').showModal();
}
$('shareFile').onclick = async () => {
  try { await navigator.share({files:[shareable]}); }
  catch (e) {
    if (e.name !== 'AbortError') $('details').textContent = '当前浏览器无法分享文件，请点「下载 MP4」或在 Safari 中打开。';
  }
};
$('result').onclose = () => {
  shareable = null;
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
// A direct tap on an actual input preserves the system picker gesture in WebViews.
$('wxHelp').hidden = !wechat && !location.pathname.endsWith('/wechat.html');
for (const input of [$('file'), $('replace'), $('fromFiles')]) {
  input.onclick = () => {stop(); input.value = ''};
  input.onchange = () => {
    const file = input.files[0];
    if (file) loadClip(file);
  };
  if (input.files[0]) loadClip(input.files[0]);
}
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

window.hangtimeReady = true;
$('loaderHint').hidden = true;
