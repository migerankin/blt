/* Reversible image abstraction: hide an image's exact RGB information into a procedurally generated abstract painting.
 * Output size is 2W x (2H+1). Each 2x2 output block stores 24 payload bits (6 bits per output pixel, 2 LSBs per RGB channel).
 * The extra last row stores a 72-bit header (magic + version + CRC32) in the 2-LSBs of its first 12 pixels.
 * Needs PNG/lossless save to reverse (the low 2 bits are fragile under JPEG/recompression/resizing).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ReversibleImage = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MAGIC = 0x4D495241; // "MIRA"
  const VERSION = 6;
  const LEGACY_VERSION = 2;
  const LEGACY_V3_VERSION = 3;
  const HEADER_BASE_BYTES = 10;
  const HEADER_BASE_GROUPS = 14; // 10 bytes = 80 bits -> 14 six-bit groups
  const HEADER_FULL_GROUPS = 72; // 54 bytes = 432 bits (encrypted header)
  const KDF_ITERATIONS = 120000;

  // ---------- CRC32 ----------
  const CRC_TABLE = (function () {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();
  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  // ---------- deterministic RNG ----------
  function hashString(s) {
    let h = 2166136261 >>> 0;
    s = String(s);
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
    return h >>> 0;
  }
  function hashSeed(seed) {
    if (typeof seed === 'number' && isFinite(seed)) {
      const v = seed >>> 0;
      return v || 0x9E3779B9;
    }
    const s = (seed === undefined || seed === null || seed === '') ? String(Date.now()) : String(seed);
    return hashString(s) || 0x9E3779B9;
  }
  function mulberry32(a) {
    a = a >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // ---------- palettes ----------
  function hexToRgb(hex) {
    const v = parseInt(hex.slice(1), 16);
    return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
  }
  function makePalLut(colors) {
    const lut = new Uint8Array(256 * 3);
    for (let i = 0; i < 256; i++) {
      const t = i / 255;
      const x = t * (colors.length - 1);
      const base = Math.min(colors.length - 2, Math.floor(x));
      let f = x - base;
      f = f * f * (3 - 2 * f);
      const a = colors[base], b = colors[base + 1];
      lut[i * 3] = Math.round(a[0] + (b[0] - a[0]) * f);
      lut[i * 3 + 1] = Math.round(a[1] + (b[1] - a[1]) * f);
      lut[i * 3 + 2] = Math.round(a[2] + (b[2] - a[2]) * f);
    }
    return lut;
  }
  const PALETTE_DEFS = [
    { key: 'aurora', name: '极光', colors: ['#061a2e', '#0f3d5e', '#1d7874', '#67d6b4', '#f2f0c9'] },
    { key: 'lava', name: '熔岩', colors: ['#160b1f', '#4a1259', '#a4235b', '#ff6b4a', '#ffd166'] },
    { key: 'cyber', name: '赛博', colors: ['#0b032d', '#2a0a5e', '#7b2ff7', '#f107a3', '#00e5ff'] },
    { key: 'dune', name: '沙丘', colors: ['#14142b', '#3a2d4a', '#8c5a4a', '#d99773', '#f6e7c8'] },
    { key: 'ocean', name: '深海', colors: ['#021b2b', '#04405c', '#0c7c8c', '#5bd6c4', '#d7f4f2'] },
    { key: 'meadow', name: '春日', colors: ['#122117', '#2f4a2f', '#628141', '#a7c957', '#f4e8c1'] },
    { key: 'sunset', name: '落日', colors: ['#2a0a3a', '#7a1c5c', '#e14b64', '#ffb35c', '#ffe8a3'] }
  ];
  const PALETTE_LIST = PALETTE_DEFS.map(function (d) {
    const colors = d.colors.map(hexToRgb);
    return { key: d.key, name: d.name, colors: colors, lut: makePalLut(colors) };
  });
  const PALETTE_MAP = {};
  PALETTE_LIST.forEach(function (p) { PALETTE_MAP[p.key] = p; });
  const STYLE_LIST = [
    { key: 'marble', name: '流体大理石' },
    { key: 'nebula', name: '星云光斑' },
    { key: 'bauhaus', name: '包豪斯构成' },
    { key: 'qr', name: '二维码' }
  ];
  const STYLE_MAP = {};
  STYLE_LIST.forEach(function (s) { STYLE_MAP[s.key] = s; });

  function rgbHue(rgb) {
    const r = rgb[0], g = rgb[1], b = rgb[2];
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), df = mx - mn;
    if (!df) return 0;
    let h;
    if (mx === r) h = ((g - b) / df + 6) % 6;
    else if (mx === g) h = (b - r) / df + 2;
    else h = (r - g) / df + 4;
    return h * 60;
  }
  function estimateImageHue(img) {
    const w = img.width, h = img.height, d = img.data;
    const step = Math.max(1, Math.floor(Math.sqrt((w * h) / 1500)));
    let sr = 0, sg = 0, sb = 0, n = 0;
    for (let y = 0; y < h; y += step) {
      for (let x = 0; x < w; x += step) {
        const i = (y * w + x) * 4;
        sr += d[i]; sg += d[i + 1]; sb += d[i + 2]; n++;
      }
    }
    return rgbHue([sr / n, sg / n, sb / n]);
  }
  function choosePalette(img, seed, requested) {
    if (requested && PALETTE_MAP[requested]) return PALETTE_MAP[requested];
    // pick the palette whose average hue is farthest from the original image hue
    const origHue = estimateImageHue(img);
    let best = null, bestDist = -1;
    for (let i = 0; i < PALETTE_LIST.length; i++) {
      const p = PALETTE_LIST[i];
      const ph = rgbHue(p.colors[Math.floor(p.colors.length * 0.6)]);
      let d = Math.abs(ph - origHue);
      if (d > 180) d = 360 - d;
      // small seeded variety while keeping strong hue contrast
      const score = d + ((seed >>> (i % 16)) & 15) * 1.5;
      if (score > bestDist) { bestDist = score; best = p; }
    }
    return best;
  }

  // ---------- procedural art styles ----------
  function sampleRawPalette(colors, t) {
    if (t < 0) t = 0; else if (t > 1) t = 1;
    const x = t * (colors.length - 1);
    const i = Math.min(colors.length - 2, Math.floor(x));
    const f = x - i;
    const a = colors[i], b = colors[i + 1];
    return [
      a[0] + (b[0] - a[0]) * f,
      a[1] + (b[1] - a[1]) * f,
      a[2] + (b[2] - a[2]) * f
    ];
  }

  function cellHash(cx, cy, seed) {
    let h = (seed ^ Math.imul(cx + 1, 374761393) ^ Math.imul(cy + 1, 668265263)) >>> 0;
    h = Math.imul(h ^ (h >>> 15), 2246822519) >>> 0;
    h = Math.imul(h ^ (h >>> 13), 3266489917) >>> 0;
    return (h ^ (h >>> 16)) >>> 0;
  }

  function mixColor(a, b, t) {
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  }
  function lightenColor(c, t) { return mixColor(c, [255, 255, 255], t); }
  function darkenColor(c, t) { return mixColor(c, [0, 0, 0], t); }

  // ---------- flat shape rasterizers (used by bauhaus-like graphic styles) ----------
  function fillAll(out, W, H, col) {
    const len = W * H * 4;
    for (let o = 0; o < len; o += 4) {
      out[o] = col[0]; out[o + 1] = col[1]; out[o + 2] = col[2]; out[o + 3] = 255;
    }
  }
  function fillRectCol(out, W, H, x, y, w, h, col) {
    let x0 = Math.round(x), y0 = Math.round(y), x1 = Math.round(x + w), y1 = Math.round(y + h);
    if (x0 < 0) x0 = 0; if (y0 < 0) y0 = 0;
    if (x1 > W) x1 = W; if (y1 > H) y1 = H;
    if (x1 <= x0 || y1 <= y0) return;
    const r = col[0], g = col[1], b = col[2];
    for (let yy = y0; yy < y1; yy++) {
      let o = (yy * W + x0) * 4;
      for (let xx = x0; xx < x1; xx++, o += 4) {
        out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = 255;
      }
    }
  }
  function makeQrParams(seed, palette, W, H) {
    const rng = mulberry32((seed ^ 0x0A11CE55) >>> 0);
    const cols = palette.colors;
    const n = 25 + 4 * Math.floor(rng() * 3);
    const mods = new Uint8Array(n * n);
    const reserved = new Uint8Array(n * n);
    function setFinder(ox, oy) {
      for (let dy = -1; dy <= 7; dy++) {
        for (let dx = -1; dx <= 7; dx++) {
          const x = ox + dx, y = oy + dy;
          if (x < 0 || y < 0 || x >= n || y >= n) continue;
          reserved[y * n + x] = 1;
          if (dx >= 0 && dx <= 6 && dy >= 0 && dy <= 6) {
            const dark = dx === 0 || dx === 6 || dy === 0 || dy === 6 ||
              (dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4);
            if (dark) mods[y * n + x] = 1;
          }
        }
      }
    }
    setFinder(0, 0);
    setFinder(n - 7, 0);
    setFinder(0, n - 7);
    // alignment pattern near bottom-right for version >= 2
    const ac = n - 7;
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        const x = ac + dx, y = ac + dy;
        if (x < 0 || y < 0 || x >= n || y >= n) continue;
        reserved[y * n + x] = 1;
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== 1) mods[y * n + x] = 1;
      }
    }
    // timing patterns
    for (let i = 8; i < n - 8; i++) {
      if (!reserved[6 * n + i]) {
        reserved[6 * n + i] = 1;
        if ((i & 1) === 0) mods[6 * n + i] = 1;
      }
      if (!reserved[i * n + 6]) {
        reserved[i * n + 6] = 1;
        if ((i & 1) === 0) mods[i * n + 6] = 1;
      }
    }
    // seeded data modules
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const idx = y * n + x;
        if (reserved[idx]) continue;
        mods[idx] = rng() < 0.47 ? 1 : 0;
      }
    }
    return {
      n: n,
      mods: mods,
      bg: lightenColor(cols[4], 0.55),
      fg: darkenColor(cols[0], 0.12),
      accent: cols[2],
      quiet: 2,
      logoX: Math.floor(n / 2) - 2,
      logoY: Math.floor(n / 2) - 2
    };
  }

  function makeStyleParams(style, seed, palette, W, H) {
    const rng = mulberry32((seed ^ hashString(style) ^ 0xA5A5A5A5) >>> 0);
    const ph = [];
    for (let i = 0; i < 12; i++) ph.push(rng() * Math.PI * 2);
    if (style === 'nebula') {
      const blobs = [];
      for (let i = 0; i < 6; i++) {
        const c = sampleRawPalette(palette.colors, 0.55 + rng() * 0.45);
        blobs.push({
          x: (rng() * 2 - 1) * 0.95,
          y: (rng() * 2 - 1) * 0.9,
          k: 1 / Math.pow(0.16 + rng() * 0.42, 2),
          amp: 0.55 + rng() * 0.95,
          sy: 0.8 + rng() * 0.55,
          r: c[0], g: c[1], b: c[2]
        });
      }
      return { ph: ph, blobs: blobs };
    }
    if (style === 'bauhaus') {
      const cellBase = Math.min(W, H) / (6 + Math.floor(rng() * 3));
      const cell = Math.max(22, Math.round(cellBase));
      const cols = Math.ceil(W / cell), rows = Math.ceil(H / cell);
      const cells = [];
      for (let cy = 0; cy < rows; cy++) {
        for (let cx = 0; cx < cols; cx++) {
          const h = cellHash(cx, cy, seed ^ 0x13579BDF);
          const bgIdx = (h >>> 2) % palette.colors.length;
          let fgIdx = (bgIdx + 1 + ((h >>> 8) % (palette.colors.length - 1))) % palette.colors.length;
          cells.push({
            shape: h % 7,
            bg: palette.colors[bgIdx],
            fg: palette.colors[fgIdx],
            p0: 0.12 + ((h >>> 11) & 63) / 63 * 0.55,
            p1: 0.18 + ((h >>> 17) & 63) / 63 * 0.38,
            p2: 0.25 + ((h >>> 23) & 31) / 31 * 0.5,
            p3: 4 + ((h >>> 5) & 7) * 2
          });
        }
      }
      return { cell: cell, cols: cols, rows: rows, cells: cells, ph: ph };
    }
    if (style === 'qr') return makeQrParams(seed, palette, W, H);
    return { ph: ph };
  }

  function renderQrArt(out, W, H, p) {
    fillAll(out, W, H, p.bg);
    const n = p.n, quiet = p.quiet;
    const mod = Math.max(1, Math.min(Math.floor(W / (n + quiet * 2)), Math.floor(H / (n + quiet * 2))));
    const size = mod * n;
    const ox = Math.floor((W - size) / 2), oy = Math.floor((H - size) / 2);
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        if (p.mods[y * n + x]) fillRectCol(out, W, H, ox + x * mod, oy + y * mod, mod, mod, p.fg);
      }
    }
    const lx = p.logoX, ly = p.logoY;
    fillRectCol(out, W, H, ox + lx * mod, oy + ly * mod, 5 * mod, 5 * mod, p.bg);
    fillRectCol(out, W, H, ox + (lx + 1) * mod, oy + (ly + 1) * mod, 3 * mod, 3 * mod, p.accent);
    fillRectCol(out, W, H, ox + (lx + 2) * mod, oy + (ly + 2) * mod, mod, mod, p.bg);
  }

  function renderArt(style, out, W, H, seed, palette, params) {
    const lut = palette.lut;
    const invW = 1 / W, invH = 1 / H;
    let x, y, o;

    if (style === 'marble') {
      const ph = params.ph;
      for (y = 0; y < H; y++) {
        const Y = y * invH * 2 - 1;
        const sy0 = Math.sin(Y * 4.1 + ph[0]);
        const cy0 = Math.cos(Y * 3.7 + ph[3]);
        const sy5 = Math.sin(Y * 12.7 + ph[5]);
        const rowBase = Y * 6.9;
        o = y * W * 4;
        for (x = 0; x < W; x++, o += 4) {
          const X = x * invW * 2 - 1;
          const wx = X + 0.40 * sy0 + 0.22 * Math.sin((X + Y) * 7.3 + ph[1]) + 0.11 * Math.cos(X * 13.1 + ph[2]);
          const wy = Y + 0.38 * cy0 + 0.22 * Math.sin((X - Y) * 6.9 + ph[4]) + 0.11 * sy5;
          const s1 = Math.sin(wx * 4.6 + wy * 3.3 + ph[6]);
          const s2 = Math.sin(wx * 9.7 - wy * 8.1 + s1 * 2.1 + ph[7]);
          const s3 = Math.sin((wx * wx + wy * wy) * 3.1 + ph[8]);
          let t = 0.5 + 0.27 * s1 + 0.17 * s2 + 0.06 * s3;
          t = t * 0.86 + 0.14 * (0.5 + 0.5 * Math.sin(X * 2.3 - Y * 1.7 + ph[9]));
          let li = (t * 255) | 0;
          if (li < 0) li = 0; else if (li > 255) li = 255;
          const k = li * 3;
          out[o] = lut[k]; out[o + 1] = lut[k + 1]; out[o + 2] = lut[k + 2]; out[o + 3] = 255;
          void rowBase;
        }
      }
      return;
    }

    if (style === 'nebula') {
      const ph = params.ph, blobs = params.blobs;
      const bg = palette.colors[0];
      for (y = 0; y < H; y++) {
        const Y = y * invH * 2 - 1;
        o = y * W * 4;
        for (x = 0; x < W; x++, o += 4) {
          const X = x * invW * 2 - 1;
          const t0 = 0.08 + 0.28 * (0.5 + 0.5 * Math.sin(X * 1.7 + Y * 2.1 + ph[0]));
          const li = Math.max(0, Math.min(255, (t0 * 255) | 0)) * 3;
          let r = bg[0] * 0.55 + lut[li] * 0.42;
          let g = bg[1] * 0.55 + lut[li + 1] * 0.42;
          let b = bg[2] * 0.55 + lut[li + 2] * 0.42;
          for (let j = 0; j < blobs.length; j++) {
            const bl = blobs[j];
            const dx = X - bl.x, dy = (Y - bl.y) * bl.sy;
            const d2 = dx * dx + dy * dy;
            const w = bl.amp / ((1 + d2 * bl.k) * (1 + d2 * bl.k));
            r += bl.r * w; g += bl.g * w; b += bl.b * w;
          }
          const wav = 0.5 + 0.5 * Math.sin(X * 4.1 - Y * 3.3 + ph[1] + Math.sin(X * 7.0 + ph[2]) * 0.8);
          r += 22 * wav; g += 18 * wav; b += 28 * wav;
          out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = 255;
        }
      }
      return;
    }

    if (style === 'bauhaus') {
      const cell = params.cell, cols = params.cols, rows = params.rows, cells = params.cells;
      for (y = 0; y < H; y++) {
        const cy0 = Math.min(rows - 1, (y / cell) | 0);
        o = y * W * 4;
        for (x = 0; x < W; x++, o += 4) {
          const cx0 = Math.min(cols - 1, (x / cell) | 0);
          const g = cells[cy0 * cols + cx0];
          const lx = x - cx0 * cell, ly = y - cy0 * cell;
          const c = cell * 0.5;
          let fg = false;
          const sh = g.shape;
          if (sh === 0) {
            const dx = lx - c, dy = ly - c;
            fg = dx * dx + dy * dy < (cell * g.p1) * (cell * g.p1);
          } else if (sh === 1) {
            fg = lx + ly < cell * (0.65 + g.p0 * 0.8);
          } else if (sh === 2) {
            fg = (((lx + ly + g.p0 * cell) / (cell * 0.2)) | 0) % 2 === 0;
          } else if (sh === 3) {
            fg = lx > cell * g.p0 && lx < cell * (g.p0 + 0.42) && ly > cell * 0.12 && ly < cell * 0.88;
          } else if (sh === 4) {
            const dx = lx - c, dy = ly - c, d = Math.sqrt(dx * dx + dy * dy);
            fg = d < cell * 0.46 && (((d / (cell * 0.12)) | 0) % 2 === 0);
          } else if (sh === 5) {
            const dx = lx, dy = ly;
            fg = dx * dx + dy * dy < (cell * (0.75 + g.p0 * 0.3)) * (cell * (0.75 + g.p0 * 0.3));
          } else {
            const dx = lx - cell * 0.72, dy = ly - cell * 0.3;
            fg = dx * dx + dy * dy < (cell * g.p1) * (cell * g.p1);
          }
          const col = fg ? g.fg : g.bg;
          const shade = 1 + 0.07 * (lx / cell - 0.5) + 0.05 * (ly / cell - 0.5);
          out[o] = col[0] * shade; out[o + 1] = col[1] * shade; out[o + 2] = col[2] * shade; out[o + 3] = 255;
        }
      }
      return;
    }

    if (style === 'qr') {
      renderQrArt(out, W, H, params);
    }
  }

  // ---------- LSB embedding ----------
  const MASK = 252;
  function writeGroup(d, idx, g) {
    d[idx] = (d[idx] & MASK) | ((g >>> 4) & 3);
    d[idx + 1] = (d[idx + 1] & MASK) | ((g >>> 2) & 3);
    d[idx + 2] = (d[idx + 2] & MASK) | (g & 3);
  }
  function readGroup(d, idx) {
    return ((d[idx] & 3) << 4) | ((d[idx + 1] & 3) << 2) | (d[idx + 2] & 3);
  }

  function packGroupsFromBytes(bytes) {
    const totalBits = bytes.length * 8;
    const n = Math.ceil(totalBits / 6);
    const groups = new Uint8Array(n);
    for (let g = 0; g < n; g++) {
      let v = 0;
      for (let k = 0; k < 6; k++) {
        const t = g * 6 + k;
        const bit = t < totalBits ? ((bytes[t >> 3] >> (7 - (t & 7))) & 1) : 0;
        v = (v << 1) | bit;
      }
      groups[g] = v;
    }
    return groups;
  }
  function readHeaderGroups(d, OW, OH, count) {
    const lastRow = OH - 1;
    const groups = new Uint8Array(count);
    for (let g = 0; g < count; g++) groups[g] = readGroup(d, (lastRow * OW + g) * 4);
    return groups;
  }
  function unpackBytesFromGroups(groups) {
    const byteCount = Math.floor(groups.length * 6 / 8);
    const bytes = new Uint8Array(byteCount);
    for (let g = 0; g < groups.length; g++) {
      const v = groups[g];
      for (let k = 0; k < 6; k++) {
        const t = g * 6 + k;
        if (t >= byteCount * 8) break;
        const bit = (v >> (5 - k)) & 1;
        bytes[t >> 3] |= bit << (7 - (t & 7));
      }
    }
    return bytes;
  }
  function packBaseHeader(flags, crc) {
    const bytes = new Uint8Array(HEADER_BASE_BYTES);
    bytes[0] = (MAGIC >>> 24) & 255;
    bytes[1] = (MAGIC >>> 16) & 255;
    bytes[2] = (MAGIC >>> 8) & 255;
    bytes[3] = MAGIC & 255;
    bytes[4] = VERSION;
    bytes[5] = flags & 255;
    bytes[6] = (crc >>> 24) & 255;
    bytes[7] = (crc >>> 16) & 255;
    bytes[8] = (crc >>> 8) & 255;
    bytes[9] = crc & 255;
    return bytes;
  }
  function parseBaseHeader(d, OW, OH) {
    if (OW < 12) throw new Error('尺寸不符合可逆抽象画格式');
    // read 12 groups first: 72 bits = 9 bytes, enough for legacy v1 header and version byte
    const bytes9 = unpackBytesFromGroups(readHeaderGroups(d, OW, OH, 12));
    const magic = ((bytes9[0] << 24) >>> 0) | (bytes9[1] << 16) | (bytes9[2] << 8) | bytes9[3];
    if ((magic >>> 0) !== MAGIC) throw new Error('未找到可逆抽象画标记（可能不是本算法生成，或已被压缩/缩放损坏）');
    const version = bytes9[4];
    if (version === 1) {
      const crc = ((bytes9[5] << 24) >>> 0) | (bytes9[6] << 16) | (bytes9[7] << 8) | bytes9[8];
      return { version: 1, encrypted: false, flags: 0, crc: crc >>> 0 };
    }
    if (version !== LEGACY_VERSION) throw new Error('不支持的版本：' + version);
    if (OW < HEADER_BASE_GROUPS) throw new Error('尺寸不符合可逆抽象画格式');
    const bytes10 = unpackBytesFromGroups(readHeaderGroups(d, OW, OH, HEADER_BASE_GROUPS));
    const flags = bytes10[5];
    const crc = ((bytes10[6] << 24) >>> 0) | (bytes10[7] << 16) | (bytes10[8] << 8) | bytes10[9];
    const encrypted = !!(flags & 1);
    const header = { version: version, encrypted: encrypted, flags: flags, crc: crc >>> 0 };
    if (encrypted) {
      if (OW < HEADER_FULL_GROUPS) throw new Error('加密画作尺寸不符合格式');
      const bytes54 = unpackBytesFromGroups(readHeaderGroups(d, OW, OH, HEADER_FULL_GROUPS));
      header.salt = bytes54.slice(10, 26);
      header.iv = bytes54.slice(26, 38);
      header.tag = bytes54.slice(38, 54);
    }
    return header;
  }

  // ---------- optional Web Crypto encryption (PBKDF2 + AES-GCM) ----------
  function getWebCrypto() {
    const wc = (typeof globalThis !== 'undefined' && globalThis.crypto) ? globalThis.crypto : null;
    if (!wc || !wc.subtle) throw new Error('当前环境不支持 Web Crypto，无法使用加密功能');
    return wc;
  }
  async function deriveAesKey(passphrase, salt) {
    const wc = getWebCrypto();
    const material = await wc.subtle.importKey(
      'raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']
    );
    return wc.subtle.deriveKey(
      { name: 'PBKDF2', salt: salt, iterations: KDF_ITERATIONS, hash: 'SHA-256' },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }
  async function encryptPayload(payload, passphrase) {
    const wc = getWebCrypto();
    const salt = wc.getRandomValues(new Uint8Array(16));
    const iv = wc.getRandomValues(new Uint8Array(12));
    const key = await deriveAesKey(passphrase, salt);
    const ctBuf = await wc.subtle.encrypt({ name: 'AES-GCM', iv: iv, tagLength: 128 }, key, payload);
    const ct = new Uint8Array(ctBuf);
    return {
      body: ct.subarray(0, ct.length - 16),
      tag: ct.subarray(ct.length - 16),
      salt: salt,
      iv: iv
    };
  }
  async function decryptPayload(body, tag, salt, iv, passphrase) {
    const key = await deriveAesKey(passphrase, salt);
    const ct = new Uint8Array(body.length + 16);
    ct.set(body, 0);
    ct.set(tag, body.length);
    try {
      const pt = await getWebCrypto().subtle.decrypt(
        { name: 'AES-GCM', iv: iv, tagLength: 128 }, key, ct
      );
      return new Uint8Array(pt);
    } catch (e) {
      throw new Error('密钥错误，或画作数据已损坏（AES-GCM 校验失败）');
    }
  }

  // ---------- output size planning (v3: arbitrary cover aspect ratio) ----------
  const MAX_OUTPUT_DIM = 8192;
  const MAX_OUTPUT_PIXELS = 12000000;
  const HEADER_GROUPS_PLAIN = 19;
  const HEADER_GROUPS_ENC = 78;
  const V3_PLAIN_BYTES = 14;
  const V3_ENC_BYTES = 58;
  const V4_HEADER_GROUPS_PLAIN = 24;
  const V4_HEADER_GROUPS_ENC = 83;
  const V4_PLAIN_BYTES = 18;
  const V4_ENC_BYTES = 62;
  const V5_SPREAD = 1.08;

  function v5CarrierSlots(W, H) {
    // Hamming matrix embedding: 3 payload bits per 7 cover slots, 6 slots per pixel
    return Math.ceil(56 * W * H / 6);
  }
  function v5RequiredPixels(W, H, hg) {
    const carrierPixels = v5CarrierSlots(W, H);
    return hg + Math.ceil(carrierPixels * V5_SPREAD);
  }

  const V6_HEADER_GROUPS_PLAIN = 16; // 18 bytes = 144 bits -> 16 nine-bit groups
  const V6_HEADER_GROUPS_ENC = 56;   // 63 bytes = 504 bits -> 56 nine-bit groups
  const V6_PLAIN_BYTES = 18;
  const V6_ENC_BYTES = 63;

  function writeGroup9(d, idx, g) {
    d[idx] = (d[idx] & 248) | ((g >>> 6) & 7);
    d[idx + 1] = (d[idx + 1] & 248) | ((g >>> 3) & 7);
    d[idx + 2] = (d[idx + 2] & 248) | (g & 7);
  }
  function readGroup9(d, idx) {
    return ((d[idx] & 7) << 6) | ((d[idx + 1] & 7) << 3) | (d[idx + 2] & 7);
  }
  function packGroups9FromBytes(bytes) {
    const totalBits = bytes.length * 8;
    const n = Math.ceil(totalBits / 9);
    const groups = new Uint16Array(n);
    for (let g = 0; g < n; g++) {
      let v = 0;
      for (let k = 0; k < 9; k++) {
        const t = g * 9 + k;
        const bit = t < totalBits ? ((bytes[t >> 3] >> (7 - (t & 7))) & 1) : 0;
        v = (v << 1) | bit;
      }
      groups[g] = v;
    }
    return groups;
  }
  function readHeaderGroupsStart9(d, count) {
    const groups = new Uint16Array(count);
    for (let i = 0; i < count; i++) groups[i] = readGroup9(d, i * 4);
    return groups;
  }
  function unpackBytesFromGroups9(groups) {
    const byteCount = Math.floor(groups.length * 9 / 8);
    const bytes = new Uint8Array(byteCount);
    for (let g = 0; g < groups.length; g++) {
      const v = groups[g];
      for (let k = 0; k < 9; k++) {
        const t = g * 9 + k;
        if (t >= byteCount * 8) break;
        const bit = (v >> (8 - k)) & 1;
        bytes[t >> 3] |= bit << (7 - (t & 7));
      }
    }
    return bytes;
  }

  function planTransform(sourceW, sourceH, opts) {
    opts = opts || {};
    if (!(sourceW >= 1) || !(sourceH >= 1)) throw new Error('图片尺寸无效');
    if (sourceW > 2000 || sourceH > 2000) throw new Error('输入图片过大（宽高上限 2000）');
    const encrypted = typeof opts.key === 'string' && opts.key.length > 0;
    const hg = encrypted ? V6_HEADER_GROUPS_ENC : V6_HEADER_GROUPS_PLAIN;
    const payloadBytes = (opts.payloadBytes && opts.payloadBytes > 0)
      ? (opts.payloadBytes | 0)
      : sourceW * sourceH * 3;
    const payloadGroups = Math.ceil(payloadBytes * 8 / 9);
    const need = hg + payloadGroups;
    let width, height, fit = 'none';
    if (opts.coverWidth && opts.coverHeight) {
      const cw = opts.coverWidth | 0, ch = opts.coverHeight | 0;
      if (cw < 1 || ch < 1) throw new Error('外衣尺寸无效');
      const scale = Math.sqrt(need / (cw * ch));
      width = Math.max(1, Math.ceil(cw * scale));
      height = Math.max(1, Math.ceil(ch * scale));
      if (width * height < need) height = Math.ceil(need / width);
      fit = 'aspect';
      if (width > MAX_OUTPUT_DIM || height > MAX_OUTPUT_DIM) {
        const fs = Math.sqrt(need / (sourceW * sourceH));
        width = Math.max(1, Math.ceil(sourceW * fs));
        height = Math.ceil(need / width);
        fit = 'crop';
      }
    } else {
      const fs = Math.sqrt(need / (sourceW * sourceH));
      width = Math.max(1, Math.ceil(sourceW * fs));
      height = Math.max(1, Math.ceil(sourceH * fs));
      if (width * height < need) height = Math.ceil(need / width);
    }
    if (width > MAX_OUTPUT_DIM || height > MAX_OUTPUT_DIM || width * height > MAX_OUTPUT_PIXELS) {
      throw new Error('输出尺寸过大，请换用更小的图片');
    }
    return {
      width: width,
      height: height,
      fit: fit,
      encrypted: encrypted,
      headerGroups: hg,
      requiredPixels: need,
      payloadBytes: payloadBytes
    };
  }

  function readHeaderGroupsStart(d, count) {
    const groups = new Uint8Array(count);
    for (let i = 0; i < count; i++) groups[i] = readGroup(d, i * 4);
    return groups;
  }

  function packV3BaseHeader(flags, crc, W, H) {
    const b = new Uint8Array(V3_PLAIN_BYTES);
    b[0] = (MAGIC >>> 24) & 255;
    b[1] = (MAGIC >>> 16) & 255;
    b[2] = (MAGIC >>> 8) & 255;
    b[3] = MAGIC & 255;
    b[4] = VERSION;
    b[5] = flags & 255;
    b[6] = (crc >>> 24) & 255;
    b[7] = (crc >>> 16) & 255;
    b[8] = (crc >>> 8) & 255;
    b[9] = crc & 255;
    b[10] = (W >>> 8) & 255;
    b[11] = W & 255;
    b[12] = (H >>> 8) & 255;
    b[13] = H & 255;
    return b;
  }

  function parseV3Header(d, OW, OH) {
    const totalPixels = OW * OH;
    if (totalPixels < HEADER_GROUPS_PLAIN) return null;
    const first = unpackBytesFromGroups(readHeaderGroupsStart(d, HEADER_GROUPS_PLAIN));
    const magic = ((first[0] << 24) >>> 0) | (first[1] << 16) | (first[2] << 8) | first[3];
    if ((magic >>> 0) !== MAGIC || first[4] !== LEGACY_V3_VERSION) return null;
    const flags = first[5];
    const crc = ((first[6] << 24) >>> 0) | (first[7] << 16) | (first[8] << 8) | first[9];
    const W = (first[10] << 8) | first[11];
    const H = (first[12] << 8) | first[13];
    if (!W || !H) throw new Error('画作头部损坏（尺寸无效）');
    const encrypted = !!(flags & 1);
    const header = {
      version: LEGACY_V3_VERSION,
      encrypted: encrypted,
      flags: flags,
      crc: crc >>> 0,
      W: W,
      H: H,
      headerGroups: HEADER_GROUPS_PLAIN
    };
    if (encrypted) {
      if (totalPixels < HEADER_GROUPS_ENC) throw new Error('加密画作尺寸不符合格式');
      const bytes58 = unpackBytesFromGroups(readHeaderGroupsStart(d, HEADER_GROUPS_ENC));
      header.salt = bytes58.slice(14, 30);
      header.iv = bytes58.slice(30, 42);
      header.tag = bytes58.slice(42, 58);
      header.headerGroups = HEADER_GROUPS_ENC;
    }
    const need = header.headerGroups + W * H * 4;
    if (totalPixels < need) throw new Error('画作尺寸不足以容纳原图数据');
    return header;
  }

  function scatterSeed(OW, OH) {
    let h = (Math.imul(OW, 73856093) ^ Math.imul(OH, 19349663) ^ 0x9E3779B9) >>> 0;
    h = Math.imul(h ^ (h >>> 16), 2246822519) >>> 0;
    h = Math.imul(h ^ (h >>> 13), 3266489917) >>> 0;
    h = (h ^ (h >>> 16)) >>> 0;
    return h || 1;
  }

  function pickHeaderPositions(OW, OH, count) {
    const total = OW * OH;
    const rng = mulberry32(scatterSeed(OW, OH));
    const seen = new Set();
    const out = [];
    let guard = 0;
    while (out.length < count) {
      const p = Math.floor(rng() * total);
      if (!seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
      guard++;
      if (guard > total * 8 + 1000) {
        for (let i = 0; i < total && out.length < count; i++) {
          if (!seen.has(i)) { seen.add(i); out.push(i); }
        }
        break;
      }
    }
    return out;
  }

  function packV4BaseHeader(flags, crc, W, H, mapSeed) {
    const b = new Uint8Array(V4_PLAIN_BYTES);
    b[0] = (MAGIC >>> 24) & 255;
    b[1] = (MAGIC >>> 16) & 255;
    b[2] = (MAGIC >>> 8) & 255;
    b[3] = MAGIC & 255;
    b[4] = VERSION;
    b[5] = flags & 255;
    b[6] = (crc >>> 24) & 255;
    b[7] = (crc >>> 16) & 255;
    b[8] = (crc >>> 8) & 255;
    b[9] = crc & 255;
    b[10] = (W >>> 8) & 255;
    b[11] = W & 255;
    b[12] = (H >>> 8) & 255;
    b[13] = H & 255;
    b[14] = (mapSeed >>> 24) & 255;
    b[15] = (mapSeed >>> 16) & 255;
    b[16] = (mapSeed >>> 8) & 255;
    b[17] = mapSeed & 255;
    return b;
  }

  function parseV4Header(d, OW, OH) {
    const total = OW * OH;
    if (total < V4_HEADER_GROUPS_PLAIN) return null;
    const pos = pickHeaderPositions(OW, OH, V4_HEADER_GROUPS_PLAIN);
    const g = new Uint8Array(pos.length);
    for (let i = 0; i < pos.length; i++) g[i] = readGroup(d, pos[i] * 4);
    const b = unpackBytesFromGroups(g);
    const magic = ((b[0] << 24) >>> 0) | (b[1] << 16) | (b[2] << 8) | b[3];
    if ((magic >>> 0) !== MAGIC || (b[4] !== 4 && b[4] !== 5)) return null;
    const flags = b[5];
    const crc = ((b[6] << 24) >>> 0) | (b[7] << 16) | (b[8] << 8) | b[9];
    const W = (b[10] << 8) | b[11];
    const H = (b[12] << 8) | b[13];
    const mapSeed = ((b[14] << 24) >>> 0) | (b[15] << 16) | (b[16] << 8) | b[17];
    if (!W || !H) throw new Error('画作头部损坏（尺寸无效）');
    const encrypted = !!(flags & 1);
    const header = {
      version: b[4],
      encrypted: encrypted,
      flags: flags,
      crc: crc >>> 0,
      W: W,
      H: H,
      mapSeed: mapSeed >>> 0,
      headerGroups: encrypted ? V4_HEADER_GROUPS_ENC : V4_HEADER_GROUPS_PLAIN
    };
    if (encrypted) {
      if (total < V4_HEADER_GROUPS_ENC) throw new Error('加密画作尺寸不符合格式');
      const posAll = pickHeaderPositions(OW, OH, V4_HEADER_GROUPS_ENC);
      const gAll = new Uint8Array(posAll.length);
      for (let i = 0; i < posAll.length; i++) gAll[i] = readGroup(d, posAll[i] * 4);
      const bAll = unpackBytesFromGroups(gAll);
      header.salt = bAll.slice(18, 34);
      header.iv = bAll.slice(34, 46);
      header.tag = bAll.slice(46, 62);
    }
    if (total < header.headerGroups + W * H * 6) throw new Error('画作尺寸不足以容纳原图数据');
    return header;
  }

  const SLOT_CH = [0, 0, 1, 1, 2, 2];
  const SLOT_BIT = [0, 1, 0, 1, 0, 1];
  function writeSlot(d, pixBase, slot, bit) {
    const idx = pixBase + SLOT_CH[slot];
    const mask = 1 << SLOT_BIT[slot];
    d[idx] = (d[idx] & ~mask) | (bit ? mask : 0);
  }
  function readSlot(d, pixBase, slot) {
    return (d[pixBase + SLOT_CH[slot]] >> SLOT_BIT[slot]) & 1;
  }
  function pickSlots(rng, count) {
    const s = [0, 1, 2, 3, 4, 5];
    for (let i = 0; i < count; i++) {
      const j = i + Math.floor(rng() * (6 - i));
      const t = s[i]; s[i] = s[j]; s[j] = t;
    }
    const out = s.slice(0, count);
    out.sort(function (a, b) { return a - b; });
    return out;
  }
  function nextPairMasks(rng) {
    const cA = 2 + Math.floor(rng() * 5);
    const cB = 8 - cA;
    const mA = pickSlots(rng, cA);
    const mB = pickSlots(rng, cB);
    return [mA, mB];
  }
  function makeBytePermutation(P, mapSeed) {
    const perm = new Uint32Array(P);
    for (let i = 0; i < P; i++) perm[i] = i;
    const rng = mulberry32((mapSeed ^ 0x9E3779B9) >>> 0);
    for (let i = P - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const t = perm[i]; perm[i] = perm[j]; perm[j] = t;
    }
    return perm;
  }

  function scanCarrierPixels(d, OW, OH, holes, cb) {
    const N = OW * OH;
    const luma = new Uint16Array(N);
    for (let i = 0; i < N; i++) {
      const o = i * 4;
      luma[i] = (d[o] >> 2) * 30 + (d[o + 1] >> 2) * 59 + (d[o + 2] >> 2) * 11;
    }
    const buckets = new Uint8Array(N);
    for (let y = 0; y < OH; y++) {
      const yy0 = y > 0 ? y - 1 : 0;
      const yy1 = y + 1 < OH ? y + 1 : OH - 1;
      const row = y * OW, row0 = yy0 * OW, row1 = yy1 * OW;
      for (let x = 0; x < OW; x++) {
        const x0 = x > 0 ? x - 1 : 0;
        const x1 = x + 1 < OW ? x + 1 : OW - 1;
        const g = Math.abs(luma[row + x0] - luma[row + x1]) +
          Math.abs(luma[row0 + x] - luma[row1 + x]) +
          Math.abs(luma[row0 + x0] - luma[row1 + x1]);
        buckets[row + x] = g < 120 ? 0 : g < 320 ? 1 : g < 780 ? 2 : 3;
      }
    }
    for (let i = 0; i < holes.length; i++) buckets[holes[i]] = 4;
    for (let b = 3; b >= 0; b--) {
      for (let pix = 0; pix < N; pix++) {
        if (buckets[pix] !== b) continue;
        if (cb(pix)) return;
      }
    }
  }

  function read3Bits(buf, bitPos) {
    const bi = bitPos >> 3;
    const off = bitPos & 7;
    if (off <= 5) return (buf[bi] >> (5 - off)) & 7;
    if (off === 6) return ((buf[bi] & 3) << 1) | (buf[bi + 1] >> 7);
    return ((buf[bi] & 1) << 2) | ((buf[bi + 1] >> 6) & 3);
  }

  function write3Bits(buf, bitPos, val) {
    const bi = bitPos >> 3;
    const off = bitPos & 7;
    if (off <= 5) {
      const shift = 5 - off;
      const mask = 7 << shift;
      buf[bi] = (buf[bi] & ~mask) | ((val & 7) << shift);
    } else if (off === 6) {
      buf[bi] = (buf[bi] & ~3) | ((val >> 1) & 3);
      buf[bi + 1] = (buf[bi + 1] & 0x7F) | ((val & 1) << 7);
    } else {
      buf[bi] = (buf[bi] & ~1) | ((val >> 2) & 1);
      buf[bi + 1] = (buf[bi + 1] & 0x3F) | ((val & 3) << 6);
    }
  }

  // ---------- v6 compact payload: PNG-style predictor + deflate ----------
  function filterPayload(payload, W, H) {
    const stride = W * 3;
    const out = new Uint8Array(payload.length);
    for (let y = 0; y < H; y++) {
      const row = y * stride;
      for (let x = 0; x < stride; x++) {
        const i = row + x;
        const pred = x >= 3 ? payload[i - 3] : (y > 0 ? payload[i - stride] : 0);
        out[i] = (payload[i] - pred) & 255;
      }
    }
    return out;
  }

  function unfilterPayload(filtered, W, H) {
    const stride = W * 3;
    const out = new Uint8Array(filtered.length);
    for (let y = 0; y < H; y++) {
      const row = y * stride;
      for (let x = 0; x < stride; x++) {
        const i = row + x;
        const pred = x >= 3 ? out[i - 3] : (y > 0 ? out[i - stride] : 0);
        out[i] = (filtered[i] + pred) & 255;
      }
    }
    return out;
  }

  async function deflateFiltered(payload, W, H) {
    if (typeof CompressionStream === 'undefined' || typeof Response === 'undefined' || typeof Blob === 'undefined') {
      return null;
    }
    try {
      const filtered = filterPayload(payload, W, H);
      const cs = new CompressionStream('deflate');
      const stream = new Blob([filtered]).stream().pipeThrough(cs);
      const buf = await new Response(stream).arrayBuffer();
      return new Uint8Array(buf);
    } catch (e) {
      return null;
    }
  }

  async function inflateUnfilter(bytes, W, H) {
    if (typeof DecompressionStream === 'undefined' || typeof Response === 'undefined' || typeof Blob === 'undefined') {
      throw new Error('当前环境不支持解压画作数据');
    }
    let arr;
    try {
      const ds = new DecompressionStream('deflate');
      const stream = new Blob([bytes]).stream().pipeThrough(ds);
      arr = await new Response(stream).arrayBuffer();
    } catch (e) {
      throw new Error('画作压缩数据损坏');
    }
    const filtered = new Uint8Array(arr);
    if (filtered.length !== W * H * 3) throw new Error('画作压缩数据长度异常');
    return unfilterPayload(filtered, W, H);
  }

  function packV6BaseHeader(flags, crc, W, H, payloadLen) {
    const b = new Uint8Array(V6_PLAIN_BYTES);
    b[0] = (MAGIC >>> 24) & 255;
    b[1] = (MAGIC >>> 16) & 255;
    b[2] = (MAGIC >>> 8) & 255;
    b[3] = MAGIC & 255;
    b[4] = VERSION;
    b[5] = flags & 255;
    b[6] = (crc >>> 24) & 255;
    b[7] = (crc >>> 16) & 255;
    b[8] = (crc >>> 8) & 255;
    b[9] = crc & 255;
    b[10] = (W >>> 8) & 255;
    b[11] = W & 255;
    b[12] = (H >>> 8) & 255;
    b[13] = H & 255;
    b[14] = (payloadLen >>> 24) & 255;
    b[15] = (payloadLen >>> 16) & 255;
    b[16] = (payloadLen >>> 8) & 255;
    b[17] = payloadLen & 255;
    return b;
  }

  function parseV6Header(d, OW, OH) {
    const totalPixels = OW * OH;
    if (totalPixels < V6_HEADER_GROUPS_PLAIN) return null;
    const first = unpackBytesFromGroups9(readHeaderGroupsStart9(d, V6_HEADER_GROUPS_PLAIN));
    const magic = ((first[0] << 24) >>> 0) | (first[1] << 16) | (first[2] << 8) | first[3];
    if ((magic >>> 0) !== MAGIC || first[4] !== VERSION) return null;
    const flags = first[5];
    const crc = ((first[6] << 24) >>> 0) | (first[7] << 16) | (first[8] << 8) | first[9];
    const W = (first[10] << 8) | first[11];
    const H = (first[12] << 8) | first[13];
    const payloadLen = ((first[14] << 24) >>> 0) | (first[15] << 16) | (first[16] << 8) | first[17];
    if (!W || !H || !payloadLen) throw new Error('画作头部损坏');
    if (payloadLen > W * H * 3) throw new Error('画作数据长度异常');
    const encrypted = !!(flags & 1);
    const compressed = !!(flags & 2);
    const header = {
      version: VERSION,
      encrypted: encrypted,
      compressed: compressed,
      flags: flags,
      crc: crc >>> 0,
      W: W,
      H: H,
      payloadLen: payloadLen >>> 0,
      headerGroups: encrypted ? V6_HEADER_GROUPS_ENC : V6_HEADER_GROUPS_PLAIN
    };
    if (encrypted) {
      if (totalPixels < V6_HEADER_GROUPS_ENC) throw new Error('加密画作尺寸不符合格式');
      const bytes62 = unpackBytesFromGroups9(readHeaderGroupsStart9(d, V6_HEADER_GROUPS_ENC));
      header.salt = bytes62.slice(18, 34);
      header.iv = bytes62.slice(34, 46);
      header.tag = bytes62.slice(46, 62);
    }
    const need = header.headerGroups + Math.ceil(header.payloadLen * 8 / 9);
    if (totalPixels < need) throw new Error('画作尺寸不足以容纳原图数据');
    return header;
  }

  async function buildPrepared(payload, crc, W, H, passphrase) {
    const encrypting = passphrase.length > 0;
    let input = payload;
    let flags = 0;
    let compressed = false;
    const comp = await deflateFiltered(payload, W, H);
    if (comp && comp.length < payload.length) {
      input = comp;
      flags |= 2;
      compressed = true;
    }
    let body = input;
    let cryptoInfo = null;
    if (encrypting) {
      flags |= 1;
      cryptoInfo = await encryptPayload(input, passphrase);
      body = cryptoInfo.body;
    }
    return {
      body: body,
      payloadBytes: body.length,
      flags: flags,
      crc: crc,
      encrypted: encrypting,
      compressed: compressed,
      width: W,
      height: H,
      salt: cryptoInfo ? cryptoInfo.salt : null,
      iv: cryptoInfo ? cryptoInfo.iv : null,
      tag: cryptoInfo ? cryptoInfo.tag : null
    };
  }

  async function preparePayload(imageData, opts) {
    opts = opts || {};
    if (!imageData || !imageData.data || !(imageData.width >= 1) || !(imageData.height >= 1)) {
      throw new Error('图片尺寸无效');
    }
    const W = imageData.width | 0, H = imageData.height | 0;
    if (W > 2000 || H > 2000) throw new Error('输入图片过大（宽高上限 2000）');
    const src = imageData.data;
    const payload = new Uint8Array(W * H * 3);
    for (let i = 0, j = 0, k = 0; i < W * H; i++, j += 4, k += 3) {
      payload[k] = src[j];
      payload[k + 1] = src[j + 1];
      payload[k + 2] = src[j + 2];
    }
    const crc = crc32(payload);
    const passphrase = typeof opts.key === 'string' ? opts.key : '';
    return await buildPrepared(payload, crc, W, H, passphrase);
  }

  // ---------- public transform / inverse ----------
  async function transform(imageData, opts) {
    opts = opts || {};
    if (!imageData || !imageData.data || !(imageData.width >= 1) || !(imageData.height >= 1)) {
      throw new Error('图片尺寸无效');
    }
    const W = imageData.width | 0, H = imageData.height | 0;
    if (W > 2000 || H > 2000) throw new Error('输入图片过大（宽高上限 2000）');
    const passphrase = typeof opts.key === 'string' ? opts.key : '';
    const encrypting = passphrase.length > 0;

    const src = imageData.data;
    const payload = new Uint8Array(W * H * 3);
    for (let i = 0, j = 0, k = 0; i < W * H; i++, j += 4, k += 3) {
      payload[k] = src[j];
      payload[k + 1] = src[j + 1];
      payload[k + 2] = src[j + 2];
    }
    const crc = crc32(payload);

    let prepared;
    if (opts.prepared) {
      const pr = opts.prepared;
      if (!pr.body || pr.width !== W || pr.height !== H || pr.crc !== crc || !!pr.encrypted !== encrypting) {
        throw new Error('预处理数据与原图不匹配');
      }
      prepared = pr;
    } else {
      prepared = await buildPrepared(payload, crc, W, H, passphrase);
    }

    const headerGroups = encrypting ? V6_HEADER_GROUPS_ENC : V6_HEADER_GROUPS_PLAIN;
    const payloadLen = prepared.payloadBytes;
    const need = headerGroups + Math.ceil(payloadLen * 8 / 9);
    const seed = hashSeed(opts.seed);
    const style = STYLE_MAP[opts.style] ? opts.style : 'bauhaus';
    const palette = choosePalette(imageData, seed, opts.palette);

    let OW, OH, out;
    if (opts.cover) {
      const cover = opts.cover;
      OW = cover.width | 0;
      OH = cover.height | 0;
      if (!(OW >= 1 && OH >= 1) || !cover.data) throw new Error('外衣图像无效');
      if (OW * OH < need) throw new Error('外衣尺寸不足以容纳原图信息');
      if (OW > MAX_OUTPUT_DIM || OH > MAX_OUTPUT_DIM || OW * OH > MAX_OUTPUT_PIXELS) {
        throw new Error('外衣尺寸过大');
      }
      out = new Uint8ClampedArray(OW * OH * 4);
      const cd = cover.data;
      for (let i = 0, j = 0; i < OW * OH; i++, j += 4) {
        out[j] = cd[j];
        out[j + 1] = cd[j + 1];
        out[j + 2] = cd[j + 2];
        out[j + 3] = 255;
      }
    } else {
      const plan = planTransform(W, H, { key: passphrase, payloadBytes: payloadLen });
      OW = plan.width;
      OH = plan.height;
      out = new Uint8ClampedArray(OW * OH * 4);
      const params = makeStyleParams(style, seed, palette, OW, OH);
      renderArt(style, out, OW, OH, seed, palette, params);
    }

    const headerBytes = new Uint8Array(encrypting ? V6_ENC_BYTES : V6_PLAIN_BYTES);
    headerBytes.set(packV6BaseHeader(prepared.flags, prepared.crc, W, H, payloadLen), 0);
    if (encrypting) {
      headerBytes.set(prepared.salt, 18);
      headerBytes.set(prepared.iv, 34);
      headerBytes.set(prepared.tag, 46);
    }
    const hg = packGroups9FromBytes(headerBytes);
    if (hg.length !== headerGroups) throw new Error('头部长度异常');
    for (let i = 0; i < hg.length; i++) writeGroup9(out, i * 4, hg[i]);

    const body = prepared.body;
    const totalBits = body.length * 8;
    const groups = Math.ceil(totalBits / 9);
    for (let g = 0; g < groups; g++) {
      let val = 0;
      for (let k = 0; k < 9; k++) {
        const t = g * 9 + k;
        const bit = t < totalBits ? ((body[t >> 3] >> (7 - (t & 7))) & 1) : 0;
        val = (val << 1) | bit;
      }
      writeGroup9(out, (hg.length + g) * 4, val);
    }

    return {
      imageData: { width: OW, height: OH, data: out },
      meta: {
        style: style,
        styleName: STYLE_MAP[style].name,
        palette: palette.key,
        paletteName: palette.name,
        seed: opts.seed === undefined ? null : opts.seed,
        seedHash: seed,
        width: W,
        height: H,
        outWidth: OW,
        outHeight: OH,
        crc: crc,
        payloadBytes: payload.length,
        storedBytes: payloadLen,
        compressed: !!prepared.compressed,
        capacityBits: W * H * 24,
        encrypted: encrypting,
        cover: !!opts.cover
      }
    };
  }

  async function inverseLegacy(imageData, opts) {
    opts = opts || {};
    const OW = imageData.width | 0, OH = imageData.height | 0;
    if (OW < 12 || OH < 3 || (OW & 1) !== 0 || (OH & 1) !== 1) {
      throw new Error('尺寸不符合可逆抽象画格式（需 2W × 2H+1）');
    }
    const d = imageData.data;
    const header = parseBaseHeader(d, OW, OH);
    const W = OW >> 1, H = (OH - 1) >> 1;
    const body = new Uint8Array(W * H * 3);
    for (let y = 0; y < H; y++) {
      const oy = y * 2;
      for (let x = 0; x < W; x++) {
        const ox = x * 2;
        const iTL = (oy * OW + ox) * 4;
        const iTR = iTL + 4;
        const iBL = ((oy + 1) * OW + ox) * 4;
        const iBR = iBL + 4;
        const g0 = readGroup(d, iTL);
        const g1 = readGroup(d, iTR);
        const g2 = readGroup(d, iBL);
        const g3 = readGroup(d, iBR);
        const v = (g0 << 18) | (g1 << 12) | (g2 << 6) | g3;
        const p = (y * W + x) * 3;
        body[p] = (v >>> 16) & 255;
        body[p + 1] = (v >>> 8) & 255;
        body[p + 2] = v & 255;
      }
    }
    let payload;
    if (header.encrypted) {
      const passphrase = typeof opts.key === 'string' ? opts.key : '';
      if (!passphrase) {
        const err = new Error('此画作已加密，请输入密钥');
        err.code = 'KEY_REQUIRED';
        throw err;
      }
      payload = await decryptPayload(body, header.tag, header.salt, header.iv, passphrase);
    } else {
      payload = body;
    }
    const crc = crc32(payload);
    if (crc !== header.crc) {
      throw new Error(header.encrypted ? '解密后校验失败（数据可能已被修改）' : 'CRC 校验失败（图像可能被有损压缩、缩放或修改过）');
    }
    const out = new Uint8ClampedArray(W * H * 4);
    for (let i = 0, j = 0, k = 0; i < W * H; i++, j += 4, k += 3) {
      out[j] = payload[k];
      out[j + 1] = payload[k + 1];
      out[j + 2] = payload[k + 2];
      out[j + 3] = 255;
    }
    return {
      imageData: { width: W, height: H, data: out },
      width: W,
      height: H,
      crc: crc,
      version: header.version,
      encrypted: header.encrypted,
      outWidth: OW,
      outHeight: OH
    };
  }

  async function inverseV3Legacy(imageData, opts) {
    opts = opts || {};
    if (!imageData || !imageData.data) throw new Error('缺少图像数据');
    const OW = imageData.width | 0, OH = imageData.height | 0;
    if (!(OW >= 1) || !(OH >= 1)) throw new Error('尺寸不符合可逆抽象画格式');
    const d = imageData.data;
    const header = parseV3Header(d, OW, OH);
    if (header) {
      const W = header.W, H = header.H, hg = header.headerGroups;
      const body = new Uint8Array(W * H * 3);
      for (let i = 0; i < W * H; i++) {
        const base = hg + i * 4;
        const g0 = readGroup(d, base * 4);
        const g1 = readGroup(d, (base + 1) * 4);
        const g2 = readGroup(d, (base + 2) * 4);
        const g3 = readGroup(d, (base + 3) * 4);
        const v = (g0 << 18) | (g1 << 12) | (g2 << 6) | g3;
        const p = i * 3;
        body[p] = (v >>> 16) & 255;
        body[p + 1] = (v >>> 8) & 255;
        body[p + 2] = v & 255;
      }
      let payload;
      if (header.encrypted) {
        const passphrase = typeof opts.key === 'string' ? opts.key : '';
        if (!passphrase) {
          const err = new Error('此画作已加密，请输入密钥');
          err.code = 'KEY_REQUIRED';
          throw err;
        }
        payload = await decryptPayload(body, header.tag, header.salt, header.iv, passphrase);
      } else {
        payload = body;
      }
      const crc = crc32(payload);
      if (crc !== header.crc) {
        throw new Error(header.encrypted ? '解密后校验失败（数据可能已被修改）' : 'CRC 校验失败（图像可能被有损压缩、缩放或修改过）');
      }
      const out = new Uint8ClampedArray(W * H * 4);
      for (let i = 0, j = 0, k = 0; i < W * H; i++, j += 4, k += 3) {
        out[j] = payload[k];
        out[j + 1] = payload[k + 1];
        out[j + 2] = payload[k + 2];
        out[j + 3] = 255;
      }
      return {
        imageData: { width: W, height: H, data: out },
        width: W,
        height: H,
        crc: crc,
        version: header.version,
        encrypted: header.encrypted,
        outWidth: OW,
        outHeight: OH
      };
    }
    return await inverseLegacy(imageData, opts);
  }

  async function inverse(imageData, opts) {
    opts = opts || {};
    if (!imageData || !imageData.data) throw new Error('缺少图像数据');
    const OW = imageData.width | 0, OH = imageData.height | 0;
    if (!(OW >= 1) || !(OH >= 1)) throw new Error('尺寸不符合可逆抽象画格式');
    const d = imageData.data;
    const header6 = parseV6Header(d, OW, OH);
    if (header6) {
      const W = header6.W, H = header6.H;
      const totalBits = header6.payloadLen * 8;
      const groups = Math.ceil(totalBits / 9);
      const body = new Uint8Array(header6.payloadLen);
      let bitPos = 0;
      for (let g = 0; g < groups; g++) {
        const v = readGroup9(d, (header6.headerGroups + g) * 4);
        for (let k = 0; k < 9; k++) {
          if (bitPos >= totalBits) break;
          const bit = (v >> (8 - k)) & 1;
          if (bit) body[bitPos >> 3] |= 1 << (7 - (bitPos & 7));
          bitPos++;
        }
      }
      let inner = body;
      if (header6.encrypted) {
        const passphrase = typeof opts.key === 'string' ? opts.key : '';
        if (!passphrase) {
          const err = new Error('此画作已加密，请输入密钥');
          err.code = 'KEY_REQUIRED';
          throw err;
        }
        inner = await decryptPayload(body, header6.tag, header6.salt, header6.iv, passphrase);
      }
      let payload;
      if (header6.compressed) {
        payload = await inflateUnfilter(inner, W, H);
      } else {
        payload = inner;
      }
      if (payload.length !== W * H * 3) throw new Error('画作数据长度异常');
      const crc = crc32(payload);
      if (crc !== header6.crc) {
        throw new Error(header6.encrypted ? '解密后校验失败（数据可能已被修改）' : 'CRC 校验失败（图像可能被有损压缩、缩放或修改过）');
      }
      const out = new Uint8ClampedArray(W * H * 4);
      for (let i = 0, j = 0, k = 0; i < W * H; i++, j += 4, k += 3) {
        out[j] = payload[k];
        out[j + 1] = payload[k + 1];
        out[j + 2] = payload[k + 2];
        out[j + 3] = 255;
      }
      return {
        imageData: { width: W, height: H, data: out },
        width: W,
        height: H,
        crc: crc,
        version: header6.version,
        encrypted: header6.encrypted,
        compressed: header6.compressed,
        outWidth: OW,
        outHeight: OH
      };
    }
    const header = parseV4Header(d, OW, OH);
    if (header) {
      const W = header.W, H = header.H, hg = header.headerGroups;
      const P = W * H * 3;
      const perm = makeBytePermutation(P, header.mapSeed);
      const rng = mulberry32((header.mapSeed ^ 0x51C0FFEE) >>> 0);
      const holes = pickHeaderPositions(OW, OH, hg).slice().sort(function (a, b) { return a - b; });
      const body = new Uint8Array(P);
      const total = OW * OH;
      let hi = 0, carriers = 0, pA = -1, pairJ = 0;
      for (let pix = 0; pix < total && pairJ < P; pix++) {
        if (hi < holes.length && pix === holes[hi]) { hi++; continue; }
        if (carriers === 0) { pA = pix; carriers = 1; continue; }
        const pB = pix;
        carriers = 0;
        const masks = nextPairMasks(rng);
        const mA = masks[0], mB = masks[1];
        let val = 0;
        const baseA = pA * 4, baseB = pB * 4;
        for (let t = 0; t < mA.length; t++) val = (val << 1) | readSlot(d, baseA, mA[t]);
        for (let t = 0; t < mB.length; t++) val = (val << 1) | readSlot(d, baseB, mB[t]);
        body[perm[pairJ]] = val;
        pairJ++;
      }
      if (pairJ !== P) throw new Error('画作尺寸不足以提取完整数据');
      let payload;
      if (header.encrypted) {
        const passphrase = typeof opts.key === 'string' ? opts.key : '';
        if (!passphrase) {
          const err = new Error('此画作已加密，请输入密钥');
          err.code = 'KEY_REQUIRED';
          throw err;
        }
        payload = await decryptPayload(body, header.tag, header.salt, header.iv, passphrase);
      } else {
        payload = body;
      }
      const crc = crc32(payload);
      if (crc !== header.crc) {
        throw new Error(header.encrypted ? '解密后校验失败（数据可能已被修改）' : 'CRC 校验失败（图像可能被有损压缩、缩放或修改过）');
      }
      const out = new Uint8ClampedArray(W * H * 4);
      for (let i = 0, j = 0, k = 0; i < W * H; i++, j += 4, k += 3) {
        out[j] = payload[k];
        out[j + 1] = payload[k + 1];
        out[j + 2] = payload[k + 2];
        out[j + 3] = 255;
      }
      return {
        imageData: { width: W, height: H, data: out },
        width: W,
        height: H,
        crc: crc,
        version: header.version,
        encrypted: header.encrypted,
        outWidth: OW,
        outHeight: OH
      };
    }
    const header3 = parseV3Header(d, OW, OH);
    if (header3) return await inverseV3Legacy(imageData, opts);
    return await inverseLegacy(imageData, opts);
  }

  function inspect(imageData) {
    try {
      if (!imageData || !imageData.data) throw new Error('缺少图像数据');
      const OW = imageData.width | 0, OH = imageData.height | 0;
      if (!(OW >= 1) || !(OH >= 1)) throw new Error('尺寸不符合可逆抽象画格式');
      const d = imageData.data;
      const v6 = parseV6Header(d, OW, OH);
      if (v6) {
        return {
          valid: true,
          encrypted: v6.encrypted,
          compressed: v6.compressed,
          version: v6.version,
          crc: v6.crc,
          width: v6.W,
          height: v6.H,
          outWidth: OW,
          outHeight: OH
        };
      }
      const v4 = parseV4Header(d, OW, OH);
      if (v4) {
        return {
          valid: true,
          encrypted: v4.encrypted,
          version: v4.version,
          crc: v4.crc,
          width: v4.W,
          height: v4.H,
          outWidth: OW,
          outHeight: OH
        };
      }
      const v3 = parseV3Header(d, OW, OH);
      if (v3) {
        return {
          valid: true,
          encrypted: v3.encrypted,
          version: v3.version,
          crc: v3.crc,
          width: v3.W,
          height: v3.H,
          outWidth: OW,
          outHeight: OH
        };
      }
      if (OW < 12 || OH < 3 || (OW & 1) !== 0 || (OH & 1) !== 1) {
        throw new Error('尺寸不符合可逆抽象画格式');
      }
      const h = parseBaseHeader(d, OW, OH);
      return {
        valid: true,
        encrypted: h.encrypted,
        version: h.version,
        crc: h.crc,
        width: OW >> 1,
        height: (OH - 1) >> 1,
        outWidth: OW,
        outHeight: OH
      };
    } catch (err) {
      return { valid: false, error: err && err.message ? err.message : String(err) };
    }
  }

  return {
    transform: transform,
    inverse: inverse,
    inspect: inspect,
    preparePayload: preparePayload,
    planTransform: planTransform,
    styles: STYLE_LIST,
    palettes: PALETTE_LIST.map(function (p) { return { key: p.key, name: p.name }; }),
    crc32: crc32,
    _internals: { hashSeed: hashSeed, renderArt: renderArt }
  };
});
