// Zero-Node pure-JS GIF89a animated encoder (LZW + NETSCAPE2.0 loop) & XSS-safe HTML5 canvas clip.
// Runs deterministically in Cloudflare Workers and Node.js with zero external dependencies.

import { escapeHtml } from './telegram-report-builder.mjs';

const ASCII_ENCODER = new TextEncoder();

function hashPrompt(str) {
  let h = 2166136261 >>> 0;
  const s = String(str ?? '');
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

function buildThemePalette(seed) {
  const palettes = [
    // Deep Ocean Cyan
    [
      [7, 13, 28], [12, 24, 48], [18, 41, 74], [28, 66, 108],
      [14, 116, 144], [6, 182, 212], [56, 189, 248], [125, 211, 252],
      [99, 102, 241], [168, 85, 247], [244, 114, 182], [250, 204, 21],
      [52, 211, 153], [226, 232, 240], [248, 250, 252], [255, 255, 255],
    ],
    // Cosmic Ember
    [
      [15, 10, 25], [30, 18, 48], [52, 28, 74], [82, 40, 104],
      [190, 24, 93], [236, 72, 153], [244, 63, 94], [251, 113, 133],
      [249, 115, 22], [251, 191, 36], [56, 189, 248], [34, 211, 238],
      [167, 139, 250], [241, 245, 249], [254, 243, 199], [255, 255, 255],
    ],
    // Emerald Tech
    [
      [6, 20, 18], [10, 36, 32], [17, 58, 50], [22, 84, 72],
      [16, 185, 129], [52, 211, 153], [110, 231, 183], [45, 212, 191],
      [14, 165, 233], [99, 102, 241], [250, 204, 21], [244, 114, 182],
      [163, 230, 53], [226, 232, 240], [236, 253, 245], [255, 255, 255],
    ],
  ];
  return palettes[seed % palettes.length];
}

function createLzwTable(paletteSize = 16) {
  const size = 4096 * paletteSize;
  return {
    genTable: new Uint32Array(size),
    valTable: new Int32Array(size),
    gen: 0,
  };
}

function lzwCompressGifFrame(pixels, minCodeSize = 4, paletteSize = 16, tableState = createLzwTable(paletteSize)) {
  const state = tableState && tableState.genTable ? tableState : createLzwTable(paletteSize);
  const { genTable, valTable } = state;
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  const bytes = [];
  let bitBuf = 0;
  let bitCount = 0;

  const emitCode = (code, size) => {
    bitBuf |= (code << bitCount);
    bitCount += size;
    while (bitCount >= 8) {
      bytes.push(bitBuf & 0xff);
      bitBuf >>= 8;
      bitCount -= 8;
    }
  };

  const resetTable = () => {
    state.gen = (state.gen + 1) >>> 0;
    if (state.gen === 0) {
      genTable.fill(0);
      state.gen = 1;
    }
  };

  resetTable();
  let nextCode = eoiCode + 1;
  let codeSize = minCodeSize + 1;
  let maxCodeLimit = 1 << codeSize;

  emitCode(clearCode, codeSize);
  let prefix = pixels[0] & (paletteSize - 1);

  for (let i = 1; i < pixels.length; i += 1) {
    const k = pixels[i] & (paletteSize - 1);
    const idx = prefix * paletteSize + k;
    if (genTable[idx] === state.gen) {
      prefix = valTable[idx];
    } else {
      emitCode(prefix, codeSize);
      if (nextCode < 4096) {
        genTable[idx] = state.gen;
        valTable[idx] = nextCode;
        nextCode += 1;
        if (nextCode === maxCodeLimit && codeSize < 12) {
          codeSize += 1;
          maxCodeLimit = 1 << codeSize;
        }
      } else {
        emitCode(clearCode, codeSize);
        resetTable();
        nextCode = eoiCode + 1;
        codeSize = minCodeSize + 1;
        maxCodeLimit = 1 << codeSize;
      }
      prefix = k;
    }
  }

  emitCode(prefix, codeSize);
  emitCode(eoiCode, codeSize);
  if (bitCount > 0) bytes.push(bitBuf & 0xff);

  // Split into <=255-byte GIF sub-blocks + 0x00 terminator
  const out = [minCodeSize];
  for (let off = 0; off < bytes.length; off += 255) {
    const len = Math.min(255, bytes.length - off);
    out.push(len);
    for (let j = 0; j < len; j += 1) out.push(bytes[off + j]);
  }
  out.push(0x00);
  return new Uint8Array(out);
}

function renderFramePixels(frameIdx, totalFrames, width, height, seed, pixels) {
  const t = (frameIdx / Math.max(1, totalFrames)) * Math.PI * 2;
  const cx = width * 0.5;
  const cy = height * 0.5;
  const mode = seed % 3;

  // 1. Clean gradient + subtle grid backdrop (indices 0..3)
  for (let y = 0; y < height; y += 1) {
    const band = Math.min(2, Math.floor((y / height) * 3));
    const isGridY = (y % 24) === 0;
    const rowOff = y * width;
    for (let x = 0; x < width; x += 1) {
      const isGridX = (x % 24) === 0;
      pixels[rowOff + x] = (isGridX && isGridY) ? 3 : ((isGridX || isGridY) && (x + y) % 4 === 0 ? 2 : band);
    }
  }

  const plot = (px, py, colorIdx) => {
    const ix = Math.round(px);
    const iy = Math.round(py);
    if (ix >= 0 && ix < width && iy >= 0 && iy < height) {
      pixels[iy * width + ix] = colorIdx;
    }
  };

  const drawDisc = (ox, oy, r, colorIdx) => {
    const r2 = r * r;
    const x0 = Math.max(0, Math.floor(ox - r));
    const x1 = Math.min(width - 1, Math.ceil(ox + r));
    const y0 = Math.max(0, Math.floor(oy - r));
    const y1 = Math.min(height - 1, Math.ceil(oy + r));
    for (let y = y0; y <= y1; y += 1) {
      const dy = y - oy;
      const dy2 = dy * dy;
      const rowOff = y * width;
      for (let x = x0; x <= x1; x += 1) {
        const dx = x - ox;
        if (dx * dx + dy2 <= r2) pixels[rowOff + x] = colorIdx;
      }
    }
  };

  // 2. Orbiting rings & glowing focal geometry
  const ringCount = 2 + (seed % 2);
  for (let rIdx = 0; rIdx < ringCount; rIdx += 1) {
    const baseR = 34 + rIdx * 24 + Math.sin(t + rIdx) * 4;
    const color = 5 + rIdx * 2;
    const steps = 160;
    for (let s = 0; s < steps; s += 1) {
      const ang = (s / steps) * Math.PI * 2 + t * (rIdx % 2 === 0 ? 1 : -1);
      const px = cx + Math.cos(ang) * baseR;
      const py = cy + Math.sin(ang) * baseR * (mode === 1 ? 0.72 : 1);
      plot(px, py, color);
      plot(px + 1, py, color);
    }
  }

  // 3. Central pulsing core
  const coreR = 14 + Math.sin(t * 2) * 3;
  drawDisc(cx, cy, coreR + 5, 4);
  drawDisc(cx, cy, coreR, 6);
  drawDisc(cx - coreR * 0.25, cy - coreR * 0.25, Math.max(3, coreR * 0.45), 14);

  // 4. Orbiting particles
  const particleCount = 6 + (seed % 4);
  for (let p = 0; p < particleCount; p += 1) {
    const phase = (p / particleCount) * Math.PI * 2;
    const orbitR = 46 + (p % 3) * 22;
    const px = cx + Math.cos(t + phase) * orbitR;
    const py = cy + Math.sin(t * (p % 2 === 0 ? 1 : 2) + phase) * (orbitR * 0.78);
    const col = 7 + (p % 6);
    drawDisc(px, py, 4.5, col);
    drawDisc(px, py, 2, 15);
  }

  // 5. Bottom pulsing waveform bars
  const barCount = 18;
  const barSpacing = Math.floor((width - 48) / barCount);
  const startX = 24;
  const baseY = height - 16;
  for (let b = 0; b < barCount; b += 1) {
    const amp = 8 + Math.round((Math.sin(t * 2 + b * 0.55 + (seed % 7)) * 0.5 + 0.5) * 24);
    const bx = startX + b * barSpacing;
    const barW = Math.max(4, barSpacing - 4);
    const col = 5 + (b % 7);
    for (let dy = 0; dy < amp; dy += 1) {
      const py = baseY - dy;
      if (py < 0) break;
      const rowOff = py * width;
      for (let dx = 0; dx < barW; dx += 1) {
        if (bx + dx < width) pixels[rowOff + bx + dx] = dy === amp - 1 ? 15 : col;
      }
    }
  }
}

export function buildAnimatedConceptGif({
  title = 'Animation',
  prompt = '',
  frames = 8,
  width = 160,
  height = 120,
} = {}) {
  const safeW = Math.max(64, Math.min(480, Math.trunc(width) || 160));
  const safeH = Math.max(64, Math.min(360, Math.trunc(height) || 120));
  const safeFrames = Math.max(2, Math.min(24, Math.trunc(frames) || 8));
  const seed = hashPrompt(`${title}\n${prompt}`);
  const palette = buildThemePalette(seed);

  const chunks = [];
  let totalBytes = 0;
  const push = (u8) => {
    chunks.push(u8);
    totalBytes += u8.byteLength;
  };

  // Header: GIF89a
  push(ASCII_ENCODER.encode('GIF89a'));

  // Logical Screen Descriptor (16-color Global Color Table -> packed 0xB3)
  const lsd = new Uint8Array(7);
  lsd[0] = safeW & 0xff;
  lsd[1] = (safeW >> 8) & 0xff;
  lsd[2] = safeH & 0xff;
  lsd[3] = (safeH >> 8) & 0xff;
  lsd[4] = 0xb3; // GCT=1, color res=4bit(3), sort=0, size=2^(3+1)=16
  lsd[5] = 0x00; // background color index
  lsd[6] = 0x00; // pixel aspect ratio
  push(lsd);

  // Global Color Table (16 * 3 = 48 bytes)
  const gct = new Uint8Array(16 * 3);
  for (let i = 0; i < 16; i += 1) {
    const rgb = palette[i] || [0, 0, 0];
    gct[i * 3] = rgb[0];
    gct[i * 3 + 1] = rgb[1];
    gct[i * 3 + 2] = rgb[2];
  }
  push(gct);

  // NETSCAPE2.0 Application Extension (infinite loop)
  const netscapeHeader = new Uint8Array([0x21, 0xff, 0x0b]);
  const netscapeId = ASCII_ENCODER.encode('NETSCAPE2.0');
  const netscapeBody = new Uint8Array([0x03, 0x01, 0x00, 0x00, 0x00]);
  push(netscapeHeader);
  push(netscapeId);
  push(netscapeBody);

  // Pre-allocate frame pixel buffer & generation-stamped LZW table
  const pixels = new Uint8Array(safeW * safeH);
  const lzwTable = createLzwTable(16);
  const delayCs = 8; // 80ms per frame

  const gce = new Uint8Array([
    0x21, 0xf9, 0x04,
    0x08, // disposal method 2 (restore to background)
    delayCs & 0xff, (delayCs >> 8) & 0xff,
    0x00, 0x00,
  ]);
  const imgDesc = new Uint8Array([
    0x2c,
    0x00, 0x00, 0x00, 0x00,
    safeW & 0xff, (safeW >> 8) & 0xff,
    safeH & 0xff, (safeH >> 8) & 0xff,
    0x00,
  ]);

  for (let f = 0; f < safeFrames; f += 1) {
    renderFramePixels(f, safeFrames, safeW, safeH, seed, pixels);
    push(gce);
    push(imgDesc);
    push(lzwCompressGifFrame(pixels, 4, 16, lzwTable));
  }

  // GIF Trailer
  push(new Uint8Array([0x3b]));

  const out = new Uint8Array(totalBytes);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

function safeInlineJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function buildInteractiveHtmlAnimation({
  title = 'Interactive Animation',
  prompt = '',
  arabic = false,
} = {}) {
  const safeTitle = String(title ?? '').trim() || 'Interactive Animation';
  const safePrompt = String(prompt ?? '').trim() || safeTitle;
  const isRtl = Boolean(arabic) || /[\u0600-\u06ff]/.test(`${safeTitle} ${safePrompt}`);
  const seed = hashPrompt(`${safeTitle}\n${safePrompt}`);
  const labels = isRtl
    ? { play: 'تشغيل', pause: 'إيقاف', save: 'حفظ إطار PNG' }
    : { play: 'Play', pause: 'Pause', save: 'Save Frame PNG' };
  const nonceBytes = new Uint8Array(12);
  crypto.getRandomValues(nonceBytes);
  const cspNonce = Array.from(nonceBytes, (b) => b.toString(16).padStart(2, '0')).join('');

  return `<!doctype html>
<html lang="${isRtl ? 'ar' : 'en'}" dir="${isRtl ? 'rtl' : 'ltr'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: data:; style-src 'nonce-${cspNonce}'; script-src 'nonce-${cspNonce}';">
<title>${escapeHtml(safeTitle)}</title>
<style nonce="${cspNonce}">
body {
  margin: 0;
  min-height: 100vh;
  display: grid;
  place-items: center;
  background: #0b1120;
  color: #f1f5f9;
  font-family: "Noto Sans Arabic", "Segoe UI", system-ui, sans-serif;
  padding: 20px;
}
.card {
  width: min(720px, 100%);
  background: #111827;
  border: 1px solid #334155;
  border-radius: 14px;
  padding: 20px;
  text-align: center;
}
h1 { margin: 0 0 6px; font-size: 1.35rem; }
p { margin: 0 0 14px; color: #94a3b8; font-size: 0.92rem; }
canvas {
  width: 100%;
  max-width: 640px;
  height: auto;
  border-radius: 10px;
  border: 1px solid #1e293b;
  background: #070d1c;
}
.controls { display: flex; gap: 10px; justify-content: center; margin-top: 14px; flex-wrap: wrap; }
button {
  background: #0284c7;
  color: #ffffff;
  border: none;
  border-radius: 8px;
  padding: 8px 16px;
  font-weight: 600;
  cursor: pointer;
}
button.secondary { background: #1e293b; border: 1px solid #334155; }
</style>
</head>
<body>
<div class="card">
  <h1>${escapeHtml(safeTitle)}</h1>
  <p>${escapeHtml(safePrompt)}</p>
  <canvas id="stage" width="640" height="360"></canvas>
  <div class="controls">
    <button type="button" id="toggleBtn">${escapeHtml(labels.pause)}</button>
    <button type="button" class="secondary" id="saveBtn">${escapeHtml(labels.save)}</button>
  </div>
</div>
<script nonce="${cspNonce}">
(function() {
  var cfg = ${safeInlineJson({ seed, playLabel: labels.play, pauseLabel: labels.pause })};
  var canvas = document.getElementById('stage');
  var ctx = canvas.getContext('2d');
  var running = true;
  var phase = 0;

  function draw() {
    var w = canvas.width;
    var h = canvas.height;
    ctx.fillStyle = '#070d1c';
    ctx.fillRect(0, 0, w, h);

    var cx = w / 2;
    var cy = h / 2;
    for (var r = 0; r < 3; r++) {
      ctx.beginPath();
      ctx.strokeStyle = r === 0 ? '#38bdf8' : (r === 1 ? '#a855f7' : '#34d399');
      ctx.lineWidth = 2.5;
      ctx.arc(cx, cy, 48 + r * 32 + Math.sin(phase + r) * 6, 0, Math.PI * 2);
      ctx.stroke();
    }
    var count = 8 + (cfg.seed % 5);
    for (var i = 0; i < count; i++) {
      var a = phase + (i / count) * Math.PI * 2;
      var rad = 64 + (i % 3) * 32;
      var x = cx + Math.cos(a) * rad;
      var y = cy + Math.sin(a * (i % 2 === 0 ? 1 : 2)) * (rad * 0.65);
      ctx.beginPath();
      ctx.fillStyle = i % 2 === 0 ? '#38bdf8' : '#f472b6';
      ctx.arc(x, y, 6, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.beginPath();
    ctx.fillStyle = '#38bdf8';
    ctx.arc(cx, cy, 20 + Math.sin(phase * 2) * 4, 0, Math.PI * 2);
    ctx.fill();
  }

  function tick() {
    if (running) {
      phase += 0.04;
      draw();
    }
    requestAnimationFrame(tick);
  }
  draw();
  requestAnimationFrame(tick);

  var toggleBtn = document.getElementById('toggleBtn');
  toggleBtn.addEventListener('click', function() {
    running = !running;
    toggleBtn.textContent = running ? cfg.pauseLabel : cfg.playLabel;
  });
  var saveBtn = document.getElementById('saveBtn');
  saveBtn.addEventListener('click', function() {
    var link = document.createElement('a');
    link.download = 'animation-frame.png';
    link.href = canvas.toDataURL('image/png');
    link.click();
  });
})();
</script>
</body>
</html>`;
}
