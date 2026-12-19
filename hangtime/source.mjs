import { BlobSource, CustomSource } from './vendor/mediabunny.min.mjs';

const CHUNK = 1024 * 1024;
const READ_ERROR = '微信无法读取这段视频。请将原片完整保存到「文件」后重新选择，或在 Safari 中打开网页。';
// Reuse a successful fallback for this selection across analysis, preview and export.
const preferBuffer = new WeakSet();

// Some embedded file providers stall on Blob.arrayBuffer(). Use cancelable
// FileReader requests only in WeChat. Each timer covers one slice, not a clip.
export function fileSource(file, signal) {
  if (typeof FileReader !== 'function' || !/MicroMessenger/i.test(globalThis.navigator?.userAgent))
    return new BlobSource(file);

  const pending = new Set();
  let disposed = false;
  function readSlice(start, end) {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      let reader, part, retryTimer, settled = false, retrying = false;
      const cancel = () => finish(signal?.reason ?? new DOMException('已取消读取', 'AbortError'));
      const timer = setTimeout(() => finish(new Error('读取文件长时间没有响应。' + READ_ERROR)), 30000);
      function releaseReader() {
        clearTimeout(retryTimer);
        if (!reader) return;
        reader.onload = reader.onerror = reader.onabort = null;
        if (reader.readyState === 1) {
          try { reader.abort(); } catch { /* Detached handlers already ignore late events. */ }
        }
        reader = null;
      }
      function finish(error, buffer) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        pending.delete(cancel);
        signal?.removeEventListener('abort', cancel);
        releaseReader();
        if (error) return reject(error);
        if (buffer?.byteLength !== end - start) return reject(new Error(READ_ERROR));
        if (retrying) preferBuffer.add(file);
        resolve(new Uint8Array(buffer));
      }
      async function retry() {
        if (settled || retrying) return;
        retrying = true;
        releaseReader();
        try {
          finish(null, await part.arrayBuffer());
        } catch (cause) {
          finish(new Error(READ_ERROR, { cause }));
        }
      }
      if (disposed) return cancel();
      pending.add(cancel);
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        part = file.slice(start, end);
        if (preferBuffer.has(file)) { retry(); return; }
        reader = new FileReader();
        reader.onload = () => {
          if (reader?.result?.byteLength === end - start) finish(null, reader.result);
          else retry();
        };
        reader.onerror = reader.onabort = retry;
        if (typeof part.arrayBuffer === 'function') retryTimer = setTimeout(retry, 4000);
        reader.readAsArrayBuffer(part);
      } catch (cause) {
        if (part) retry();
        else finish(new Error(READ_ERROR, { cause }));
      }
    });
  }

  return new CustomSource({
    getSize: () => file.size,
    prefetchProfile: 'fileSystem',
    async read(start, end) {
      if (end - start <= CHUNK) return readSlice(start, end);
      const bytes = new Uint8Array(end - start);
      for (let pos = start; pos < end; pos += CHUNK)
        bytes.set(await readSlice(pos, Math.min(end, pos + CHUNK)), pos - start);
      return bytes;
    },
    dispose() {
      disposed = true;
      for (const cancel of pending) cancel();
    },
  });
}
