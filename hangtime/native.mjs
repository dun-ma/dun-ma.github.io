// Only used if the browser can play the source, but has no WebCodecs decoder.
// Sample a visible muted player. On an unresponsive player the partial analysis
// is optional: the user can still open the timeline and select a time manually.
function until(el, type, ms, signal) {
  return new Promise(resolve => {
    const ready = () => finish(true), skip = () => finish(false);
    function finish(value) {
      clearTimeout(timer);
      el.removeEventListener(type, ready);
      el.removeEventListener('error', skip);
      signal.removeEventListener('abort', skip);
      resolve(value);
    }
    const timer = setTimeout(skip, ms);
    el.addEventListener(type, ready);
    el.addEventListener('error', skip);
    signal.addEventListener('abort', skip, {once:true});
  });
}

export async function samplePlayer(file, info, Finder, video, signal, progress) {
  const scale = 224 / Math.max(info.width, info.height);
  const w = Math.max(1, Math.round(info.width * scale));
  const h = Math.max(1, Math.round(info.height * scale));
  const finder = new Finder(w,h);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', {alpha:false,willReadFrequently:true});
  let url;
  video.hidden = false;
  video.muted = true;
  video.playsInline = true;
  const thumbs = [];
  try {
    url = URL.createObjectURL(file);
    const ready = until(video, 'loadeddata', 3000, signal);
    video.src = url;
    video.load();
    if (!await ready) return;
    // A short group of adjacent samples around each timeline thumbnail.
    const start = performance.now();
    for (let i=0; i<12; i++) {
      const center = (i + .5) * info.duration / 12;
      const step = Math.min(.08, info.duration / 42);
      for (let j=-1; j<=1; j++) {
        signal.throwIfAborted();
        if (performance.now() - start > 8000) return;
        const sought = until(video, 'seeked', 950, signal);
        video.currentTime = center + j * step;
        if (!await sought) return;
        ctx.drawImage(video,0,0,w,h);
        finder.add(video.currentTime, ctx.getImageData(0,0,w,h).data);
        if (j === 0) {
          const still = canvas.cloneNode();
          still.getContext('2d').drawImage(canvas,0,0);
          thumbs.push(still);
        }
        progress((i * 3 + j + 2) / 36);
      }
    }
    if (thumbs.length === 12) {
      info.thumbnails = thumbs;
      info.moments = finder.moments(info.duration);
    }
  } catch {
    signal.throwIfAborted();
  } finally {
    video.pause();
    video.removeAttribute('src');
    video.load();
    video.hidden = true;
    if (url) URL.revokeObjectURL(url);
  }
}
