// Export an animated meme as a locally encoded H.264 MP4.
// GIF and animated WebP frames are explicitly decoded; drawing an HTMLImageElement
// repeatedly does NOT reliably advance its animation on a canvas.
function stickerBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function imageMime(bytes) {
  if (bytes.length >= 6 && String.fromCharCode(...bytes.slice(0, 6)).startsWith('GIF8')) {
    return 'image/gif';
  }
  if (bytes.length >= 12 &&
      String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' &&
      String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP') {
    return 'image/webp';
  }
  if (bytes.length >= 8 && bytes[0] === 137 && bytes[1] === 80 &&
      bytes[2] === 78 && bytes[3] === 71) {
    return 'image/png';
  }
  if (bytes[0] === 255 && bytes[1] === 216) return 'image/jpeg';
  throw new Error('Unsupported sticker image. Use PNG, JPEG, GIF or WebP.');
}

async function prepareSticker(layer) {
  const bytes = stickerBytes(layer.bytes);
  const type = imageMime(bytes);
  if ((type === 'image/gif' || type === 'image/webp') && 'ImageDecoder' in window &&
      await ImageDecoder.isTypeSupported(type)) {
    const decoder = new ImageDecoder({ data: bytes, type });
    try {
      await decoder.tracks.ready;
      const track = decoder.tracks.selectedTrack;
      if (!track) throw new Error('No image track found.');
      const frames = [];
      const durations = [];
      const count = Math.min(track.frameCount, 600);
      for (let i = 0; i < count; i++) {
        const result = await decoder.decode({ frameIndex: i, completeFramesOnly: true });
        // A VideoFrame can be drawn directly with CanvasRenderingContext2D.drawImage.
        frames.push(result.image);
        durations.push(Math.max(20000, result.image.duration || 100000));
      }
      if (!frames.length) throw new Error('No frames decoded.');
      const totalDuration = durations.reduce((sum, duration) => sum + duration, 0);
      return {
        frameAt(timeUs) {
          let elapsed = timeUs % totalDuration;
          for (let i = 0; i < frames.length; i++) {
            if (elapsed < durations[i]) return frames[i];
            elapsed -= durations[i];
          }
          return frames[frames.length - 1];
        },
        close() { for (const frame of frames) frame.close(); }
      };
    } finally {
      decoder.close();
    }
  }
  if (type === 'image/gif' || type === 'image/webp') {
    throw new Error('This browser cannot decode animated ' + type.split('/')[1] +
      '. Use a recent Chrome or Edge browser.');
  }
  const bitmap = await createImageBitmap(new Blob([bytes], { type }));
  return { frameAt() { return bitmap; }, close() { bitmap.close(); } };
}

// On iOS, ImageDecoder is unavailable even in Chrome. Record the browser's
// native animated image rendering rather than requiring that API.
function isMobilePlatform() {
  return /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function supportedMp4RecorderType() {
  if (!('MediaRecorder' in window) || !('isTypeSupported' in MediaRecorder)) return null;
  return ['video/mp4;codecs=avc1.42E01E', 'video/mp4;codecs=avc1', 'video/mp4']
    .find(type => MediaRecorder.isTypeSupported(type)) || null;
}

let sharedWebPDecoder;
let decoderScriptPromise;
function loadWebPDecoder() {
  if (typeof window.createWebPFrameDecoder === 'function') return Promise.resolve();
  if (!decoderScriptPromise) {
    decoderScriptPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = '/webp_decoder.js';
      script.onload = () => typeof window.createWebPFrameDecoder === 'function'
        ? resolve() : reject(new Error('WebP decoder did not initialize.'));
      script.onerror = () => reject(new Error('Could not load WebP decoder script.'));
      document.head.appendChild(script);
    });
  }
  return decoderScriptPromise;
}


async function prepareNativeSticker(layer) {
  const bytes = stickerBytes(layer.bytes);
  const type = imageMime(bytes);
  if (type === 'image/webp') {
    await loadWebPDecoder();
    if (!sharedWebPDecoder) {
      sharedWebPDecoder = window.createWebPFrameDecoder();
      await sharedWebPDecoder.waitRuntime();
    }
    const animation = await sharedWebPDecoder.decodeFrames(bytes);
    if (!animation.frames.length) throw new Error('Animated WebP has no frames.');
    if (animation.width * animation.height * animation.frames.length > 90000000) {
      throw new Error('This animated sticker is too large to export on a phone.');
    }
    const frames = animation.frames.map(frame => {
      const rgba = new Uint8ClampedArray(frame.rgba.length * 4);
      for (let i = 0; i < frame.rgba.length; i++) {
        const pixel = frame.rgba[i] >>> 0;
        const offset = i * 4;
        rgba[offset] = pixel >>> 24;
        rgba[offset + 1] = (pixel >>> 16) & 255;
        rgba[offset + 2] = (pixel >>> 8) & 255;
        rgba[offset + 3] = pixel & 255;
      }
      const canvas = document.createElement('canvas');
      canvas.width = animation.width;
      canvas.height = animation.height;
      const ctx = canvas.getContext('2d');
      ctx.putImageData(new ImageData(rgba, animation.width, animation.height), 0, 0);
      return { canvas, duration: Math.max(20, frame.duration || 100) };
    });
    const totalMs = frames.reduce((sum, frame) => sum + frame.duration, 0);
    return {
      frameAt(timeUs) {
        let elapsed = (timeUs / 1000) % totalMs;
        for (const frame of frames) {
          if (elapsed < frame.duration) return frame.canvas;
          elapsed -= frame.duration;
        }
        return frames[frames.length - 1].canvas;
      },
      close() { frames.length = 0; }
    };
  }
  // Static PNG/JPEG can be drawn as-is. Animated GIF needs a separate
  // frame decoder; never silently export it as a still image.
  if (type === 'image/gif') {
    throw new Error('Animated GIF export on iPhone is not supported yet. Use an animated WebP sticker.');
  }
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const img = new Image();
  img.src = url;
  try { await img.decode(); }
  catch (error) { URL.revokeObjectURL(url); throw error; }
  return { frameAt() { return img; }, close() { URL.revokeObjectURL(url); } };
}

// Load the same web font used by Flutter before measuring and drawing text.
// Without this, Safari silently substitutes a different font and changes wrapping.
const exportFontFamilies = {
  'Arial': 'Arimo', 'Georgia': 'Gelasio',
  'Courier New': 'Cousine', 'Times New Roman': 'Tinos'
};
async function prepareExportFonts(project) {
  const families = [...new Set((project.textLayers || [])
    .map(layer => exportFontFamilies[layer.font] || layer.font || 'Roboto'))];
  if (!families.length) return;
  const cssUrl = 'https://fonts.googleapis.com/css2?' +
    families.map(family => 'family=' + encodeURIComponent(family).replace(/%20/g, '+') +
      ':ital,wght@0,400;0,700;1,400;1,700').join('&') + '&display=swap';
  if (!document.getElementById('meme-export-fonts')) {
    const link = document.createElement('link');
    link.id = 'meme-export-fonts';
    link.rel = 'stylesheet';
    link.href = cssUrl;
    document.head.appendChild(link);
    await new Promise(resolve => {
      link.onload = resolve;
      link.onerror = resolve;
      setTimeout(resolve, 5000);
    });
  }
  await Promise.all(families.map(async family => {
    try { await document.fonts.load('28px "' + family.replace(/"/g, '') + '"'); }
    catch (_) { /* Keep export available even when fonts are offline. */ }
  }));
}

async function decodeSoundtrack(project) {
  if (!project.soundtrack) return null;
  const bytes = stickerBytes(project.soundtrack);
  const audioContext = new (window.AudioContext || window.webkitAudioContext)();
  try {
    const buffer = await audioContext.decodeAudioData(bytes.buffer.slice(0));
    if (!buffer.length) throw new Error('The selected sound file is empty.');
    return { audioContext, buffer };
  } catch (error) {
    await audioContext.close();
    throw new Error('Could not decode the selected sound file: ' + error.message);
  }
}

async function recordMobileMeme(project, render) {
  await prepareExportFonts(project);
  const mimeType = supportedMp4RecorderType();
  if (!mimeType) throw new Error('This mobile browser cannot record MP4. Try updating iOS.');
  const width = 720, height = 1280, fps = 30, seconds = 6;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  if (typeof canvas.captureStream !== 'function') {
    throw new Error('This mobile browser cannot capture the meme canvas.');
  }
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('Could not initialize mobile video canvas.');
  const stickers = [];
  let stream, recorder, soundtrack, audioSource;
  try {
    for (const layer of project.layers) stickers.push(await prepareNativeSticker(layer));
    // Keep a live rendering loop; browsers advance GIF/WebP HTMLImageElements
    // with their own animation clocks. Unlike ImageDecoder this needs no WebCodecs.
    let animationStart = performance.now();
    const draw = () => render(ctx, project, stickers, (performance.now() - animationStart) * 1000, width, height);
    draw();
    stream = canvas.captureStream(fps);
    if (project.soundtrack) {
      soundtrack = await decodeSoundtrack(project);
      const destination = soundtrack.audioContext.createMediaStreamDestination();
      const gain = soundtrack.audioContext.createGain();
      gain.gain.value = Math.max(0, Math.min(1, project.soundtrackVolume ?? 1));
      audioSource = soundtrack.audioContext.createBufferSource();
      audioSource.buffer = soundtrack.buffer;
      audioSource.loop = true;
      audioSource.connect(gain);
      gain.connect(destination);
      await soundtrack.audioContext.resume();
      const audioTrack = destination.stream.getAudioTracks()[0];
      if (!audioTrack) throw new Error('Audio capture is not supported on this browser.');
      stream.addTrack(audioTrack);
    }
    recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 2500000 });
    const chunks = [];
    const completed = new Promise((resolve, reject) => {
      recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
      recorder.onerror = event => reject(event.error || new Error('Mobile MP4 recording failed.'));
      recorder.onstop = () => chunks.length ? resolve(new Blob(chunks, { type: 'video/mp4' })) :
        reject(new Error('Mobile recorder produced an empty video.'));
    });
    recorder.start();
    if (audioSource) audioSource.start();
    const start = performance.now();
    animationStart = start;
    await new Promise((resolve, reject) => {
      function tick(now) {
        if (recorder.state === 'inactive') return reject(new Error('Recording stopped unexpectedly.'));
        draw();
        if (now - start < seconds * 1000) requestAnimationFrame(tick);
        else resolve();
      }
      requestAnimationFrame(tick);
    });
    recorder.stop();
    const blob = await completed;
    downloadMp4(blob);
  } finally {
    if (recorder && recorder.state !== 'inactive') recorder.stop();
    if (audioSource) { try { audioSource.stop(); } catch (_) {} }
    if (stream) stream.getTracks().forEach(track => track.stop());
    if (soundtrack) await soundtrack.audioContext.close();
    stickers.forEach(sticker => sticker.close());
  }
}

function downloadMp4(blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'animated-meme-whatsapp-status.mp4';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function drawMemeFrame(ctx, project, stickers, timeUs, width, height) {
  const square = width;
  const top = (height - square) / 2;
  const editorWidth = project.canvasWidth || 400;
  const scale = square / editorWidth;
  const font = (project.captionFont || 'Roboto').replace(/"/g, '');
  const bg = '#' + (project.background >>> 0).toString(16).padStart(8, '0').slice(2);
  const fg = '#' + (project.textColor >>> 0).toString(16).padStart(8, '0').slice(2);
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = bg;
  ctx.fillRect(0, top, square, square);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, top, square, square);
  ctx.clip();
  project.layers.forEach((layer, index) => {
    const x = layer.x * scale, y = top + layer.y * scale;
    const size = layer.size * scale;
    ctx.save();
    ctx.translate(x + size / 2, y + size / 2);
    ctx.rotate(layer.angle || 0);
    ctx.drawImage(stickers[index].frameAt(timeUs), -size / 2, -size / 2, size, size);
    ctx.restore();
  });
  ctx.fillStyle = fg;
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';
  const drawWrappedText = (value, x, y, maxWidth, fontSize) => {
    let row = 0;
    for (const paragraph of value.split('\n')) {
      let line = '';
      for (const word of paragraph.split(/\s+/).filter(Boolean)) {
        const next = line ? line + ' ' + word : word;
        if (line && ctx.measureText(next).width > maxWidth) {
          ctx.fillText(line, x, y + row++ * fontSize * 1.2);
          line = word;
        } else line = next;
      }
      ctx.fillText(line, x, y + row++ * fontSize * 1.2);
    }
  };
  if (Array.isArray(project.textLayers)) {
    for (const layer of project.textLayers) {
      const fontSize = (layer.fontSize || 28) * scale;
      ctx.save();
      ctx.fillStyle = '#' + ((layer.color ?? project.textColor) >>> 0)
        .toString(16).padStart(8, '0').slice(2);
      ctx.textAlign = layer.align || 'left';
      const style = (layer.italic ? 'italic ' : '') + (layer.bold ? 'bold ' : '');
      const selectedFamily = layer.font || font;
      const renderFamily = exportFontFamilies[selectedFamily] || selectedFamily;
      ctx.font = style + fontSize + 'px "' + renderFamily.replace(/"/g, '') + '"';
      const boxX = (layer.x + 8) * scale;
      const boxY = top + (layer.y + 22) * scale;
      const boxWidth = Math.max(20, (layer.width - 16) * scale);
      ctx.translate(boxX + boxWidth / 2, boxY);
      ctx.rotate(layer.angle || 0);
      ctx.translate(-(boxX + boxWidth / 2), -boxY);
      drawWrappedText(layer.text || '', (layer.x + 8) * scale,
        top + (layer.y + 22) * scale,
        Math.max(20, (layer.width - 16) * scale * 0.86), fontSize);
      ctx.restore();
    }
  } else if (project.caption) {
    const fontSize = (project.captionSize || 28) * scale;
    ctx.font = fontSize + 'px "' + font + '"';
    drawWrappedText(project.caption, (project.captionX || 12) * scale,
      top + (project.captionY || 40) * scale,
      (project.captionWidth || 240) * scale, fontSize);
  }
  ctx.restore();
}

window.exportAnimatedMeme = async function (json) {
  const project = JSON.parse(json);
  await prepareExportFonts(project);
  const needsNativeDecoder = project.layers.some(layer => {
    const type = imageMime(stickerBytes(layer.bytes));
    return type === 'image/webp' || type === 'image/gif';
  });
  if (isMobilePlatform() && (project.soundtrack || (needsNativeDecoder && !('ImageDecoder' in window)))) {
    return recordMobileMeme(project, drawMemeFrame);
  }
  if (!('VideoEncoder' in window) || !('VideoFrame' in window)) {
    throw new Error('MP4 export requires WebCodecs in a recent Chrome or Edge browser.');
  }
  const width = 720, height = 1280, fps = 30, seconds = 6;
  const codec = 'avc1.42001f';
  const support = await VideoEncoder.isConfigSupported({
    codec, width, height, bitrate: 2500000, framerate: fps,
    avc: { format: 'avc' }
  });
  if (!support.supported) throw new Error('H.264 encoding is not supported by this browser.');

  const { Muxer, ArrayBufferTarget } = await import('https://esm.sh/mp4-muxer@5.2.2');
  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target, video: { codec: 'avc', width, height },
    ...(project.soundtrack ? { audio: { codec: 'aac', sampleRate: 48000, numberOfChannels: 2 } } : {}),
    fastStart: 'in-memory',
    firstTimestampBehavior: 'offset'
  });
  let failure;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      try {
        // Some Chromium encoders supply a null colorSpace. mp4-muxer
        // dereferences it when writing the AVC sample description.
        const decoderConfig = meta?.decoderConfig;
        const safeMeta = decoderConfig ? {
          ...meta,
          decoderConfig: {
            ...decoderConfig,
            colorSpace: decoderConfig.colorSpace || {
              primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false
            }
          }
        } : (meta || {});
        // Chromium may omit EncodedVideoChunk.duration, but mp4-muxer
        // requires a finite non-negative sample duration.
        const duration = Number.isFinite(chunk.duration) && chunk.duration >= 0
          ? chunk.duration : Math.round(1000000 / 30);
        const encoded = new Uint8Array(chunk.byteLength);
        chunk.copyTo(encoded);
        const fixedChunk = new EncodedVideoChunk({
          type: chunk.type, timestamp: chunk.timestamp, duration, data: encoded
        });
        muxer.addVideoChunk(fixedChunk, safeMeta);
      } catch (error) { failure = error; }
    },
    error: error => { failure = error; }
  });
  const stickers = [];
  let soundtrack, audioEncoder;
  try {
    if (project.soundtrack) {
      if (!('AudioEncoder' in window) || !('AudioData' in window)) {
        throw new Error('Audio MP4 export requires a browser supporting WebCodecs audio encoding.');
      }
      soundtrack = await decodeSoundtrack(project);
      const audioSupport = await AudioEncoder.isConfigSupported({
        codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 128000
      });
      if (!audioSupport.supported) throw new Error('AAC audio encoding is unavailable in this browser.');
      audioEncoder = new AudioEncoder({
        output: (chunk, meta) => {
          try { muxer.addAudioChunk(chunk, meta); }
          catch (error) { failure = error; }
        },
        error: error => { failure = error; }
      });
      audioEncoder.configure({
        codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 128000
      });
    }
    encoder.configure({
      codec, width, height, bitrate: 2500000, framerate: fps,
      avc: { format: 'avc' }
    });
    for (const layer of project.layers) stickers.push(await prepareSticker(layer));

    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('Could not create video drawing canvas.');
    for (let i = 0; i < fps * seconds; i++) {
      if (failure) throw failure;
      const timeUs = Math.round(i * 1000000 / fps);
      drawMemeFrame(ctx, project, stickers, timeUs, width, height);
      const frame = new VideoFrame(canvas, { timestamp: timeUs, duration: Math.round(1000000 / fps) });
      encoder.encode(frame, { keyFrame: i % (fps * 2) === 0 });
      frame.close();
      if (encoder.encodeQueueSize > 8) await new Promise(resolve => setTimeout(resolve, 10));
    }
    await encoder.flush();
    if (audioEncoder) {
      const buffer = soundtrack.buffer;
      const sampleRate = 48000;
      const frameCount = Math.round(seconds * sampleRate);
      const channels = 2;
      const samplesPerChunk = 1024;
      const volume = Math.max(0, Math.min(1, project.soundtrackVolume ?? 1));
      // Linear resampling also handles mono and non-48kHz source files.
      const left = buffer.getChannelData(0);
      const right = buffer.getChannelData(Math.min(1, buffer.numberOfChannels - 1));
      for (let offset = 0; offset < frameCount; offset += samplesPerChunk) {
        const count = Math.min(samplesPerChunk, frameCount - offset);
        const planar = new Float32Array(count * channels);
        for (let i = 0; i < count; i++) {
          const pos = ((offset + i) * buffer.sampleRate / sampleRate) % buffer.length;
          const a = Math.floor(pos), b = (a + 1) % buffer.length, t = pos - a;
          planar[i] = (left[a] * (1 - t) + left[b] * t) * volume;
          planar[count + i] = (right[a] * (1 - t) + right[b] * t) * volume;
        }
        const audio = new AudioData({
          format: 'f32-planar', sampleRate, numberOfFrames: count,
          numberOfChannels: channels,
          timestamp: Math.round(offset * 1000000 / sampleRate), data: planar
        });
        audioEncoder.encode(audio);
        audio.close();
        if (audioEncoder.encodeQueueSize > 12) {
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      }
      await audioEncoder.flush();
    }
    if (failure) throw failure;
    muxer.finalize();
    const blob = new Blob([target.buffer], { type: 'video/mp4' });
    downloadMp4(blob);
  } finally {
    encoder.close();
    if (audioEncoder) audioEncoder.close();
    if (soundtrack) await soundtrack.audioContext.close();
    for (const sticker of stickers) sticker.close();
  }
};
