// Clan emblems for the website and the game client: a generated gallery (the client ships none) and validation of
// uploaded images (re-encoded). The client loads emblems through Direct3D, which reads BMP, PNG and JPEG whatever the file name.
const crypto = require('crypto');
const zlib = require('zlib');

const SIZE = 32;
const MAX_UPLOAD = 64 * 1024;
const MAX_SIDE = 1024; // the 64 KB upload cap keeps the decoded size small anyway
const BACKGROUND = [40, 41, 42];
const COLOURS = [[242, 176, 30], [228, 228, 228], [232, 145, 45], [229, 83, 61]]; // site palette: amber, silver, orange, alert red

// Shapes on [-1, 1]^2, y pointing down; `badge` shapes get a darker inner copy (scaled to 70%) for a rim.
const SHAPES = [
  { badge: true, inside: (x, y) => Math.abs(x) <= 0.8 && y >= -0.85 && (y <= 0.2 || Math.abs(x) <= ((0.95 - y) * 0.8) / 0.75) }, // shield
  { badge: true, inside: (x, y) => x * x + y * y <= 0.64 }, // round
  { badge: false, inside: star },
  { badge: true, inside: (x, y) => Math.abs(x) + Math.abs(y) <= 0.85 }, // diamond
  { badge: true, inside: (x, y) => Math.abs(y) <= 0.72 && Math.abs(x) + Math.abs(y) * 0.577 <= 0.85 }, // hexagon
  { badge: false, inside: (x, y) => { const v = y + 0.8 * Math.abs(x); return Math.abs(x) <= 0.85 && ((v > -0.6 && v < -0.2) || (v > 0.1 && v < 0.5)); } }, // chevrons
];
const GALLERY_SIZE = SHAPES.length * COLOURS.length;

// 5-point star: 10 vertices alternating outer/inner radius, even-odd point-in-polygon test
const STAR = Array.from({ length: 10 }, (_, i) => {
  const r = i % 2 ? 0.38 : 0.92;
  const a = (i * Math.PI) / 5;
  return [r * Math.sin(a), -r * Math.cos(a) + 0.06];
});
function star(x, y) {
  let inside = false;
  for (let i = 0, j = STAR.length - 1; i < STAR.length; j = i++) {
    const [xi, yi] = STAR[i];
    const [xj, yj] = STAR[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function bmp(pixel) {
  const row = SIZE * 3;
  const buf = Buffer.alloc(54 + row * SIZE);
  buf.write('BM', 0);
  buf.writeUInt32LE(buf.length, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(SIZE, 18);
  buf.writeInt32LE(SIZE, 22); // bottom-up
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const [r, g, b] = pixel(x, SIZE - 1 - y);
      const o = 54 + y * row + x * 3;
      buf[o] = b;
      buf[o + 1] = g;
      buf[o + 2] = r;
    }
  }
  return buf;
}

const cache = new Map();

// Gallery emblem n (0..GALLERY_SIZE-1), 4x4 supersampled.
function galleryEmblem(n) {
  if (cache.has(n)) return cache.get(n);
  const shape = SHAPES[Math.floor(n / COLOURS.length)];
  const colour = COLOURS[n % COLOURS.length];
  const dark = colour.map((c) => Math.round(c * 0.45));
  const img = bmp((px, py) => {
    const acc = [0, 0, 0];
    for (let sy = 0; sy < 4; sy++) {
      for (let sx = 0; sx < 4; sx++) {
        const x = ((px + (sx + 0.5) / 4) / SIZE) * 2 - 1;
        const y = ((py + (sy + 0.5) / 4) / SIZE) * 2 - 1;
        let c = BACKGROUND;
        if (shape.inside(x, y)) c = shape.badge && shape.inside(x / 0.7, y / 0.7) && !shape.inside(x / 0.45, y / 0.45) ? dark : colour;
        for (let i = 0; i < 3; i++) acc[i] += c[i];
      }
    }
    return acc.map((v) => Math.round(v / 16));
  });
  cache.set(n, img);
  return img;
}

// A clan's emblem: uploaded image, chosen gallery emblem ('g<n>'), or a gallery emblem picked from the name.
function clanEmblem(clan) {
  if (clan.emblem === 'u' && clan.emblemData) return { data: clan.emblemData, type: 'image/bmp' }; // always prepareUpload's output
  const chosen = /^g(\d+)$/.exec(clan.emblem || '');
  const n = chosen && Number(chosen[1]) < GALLERY_SIZE ? Number(chosen[1]) : crypto.createHash('md5').update(clan.name.toLowerCase()).digest()[0] % GALLERY_SIZE;
  return { data: galleryEmblem(n), type: 'image/bmp' };
}

// Uploads are decoded here and rebuilt as our own 32x32 BMP: only pixels reach the clients, never the uploaded bytes
// (every lobby client feeds emblems to its old image loader). PNG (CRCs and sizes checked) and uncompressed BMP.
function decodePng(buf) {
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a) return null;
  let o = 8;
  let hdr = null;
  let palette = null;
  let trns = null;
  const idat = [];
  for (;;) {
    if (o + 12 > buf.length) return null;
    const len = buf.readUInt32BE(o);
    const type = buf.toString('latin1', o + 4, o + 8);
    if (o + 12 + len > buf.length || zlib.crc32(buf.subarray(o + 4, o + 8 + len)) !== buf.readUInt32BE(o + 8 + len)) return null;
    const d = buf.subarray(o + 8, o + 8 + len);
    o += 12 + len;
    if (type === 'IHDR' && len === 13) hdr = { w: d.readUInt32BE(0), h: d.readUInt32BE(4), depth: d[8], color: d[9], interlace: d[12] };
    else if (type === 'PLTE') palette = d;
    else if (type === 'tRNS') trns = d;
    else if (type === 'IDAT') idat.push(d);
    else if (type === 'IEND') break;
  }
  if (!hdr || hdr.interlace !== 0 || !sideOk(hdr.w, hdr.h)) return null;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[hdr.color];
  if (!channels || !(hdr.depth === 8 || (hdr.color === 3 && [1, 2, 4].includes(hdr.depth))) || (hdr.color === 3 && !palette)) return null;
  const stride = Math.ceil((hdr.w * channels * hdr.depth) / 8);
  const bpp = Math.max(1, (channels * hdr.depth) / 8);
  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: (stride + 1) * hdr.h });
  } catch {
    return null;
  }
  if (raw.length !== (stride + 1) * hdr.h) return null;
  const px = Buffer.alloc(stride * hdr.h);
  for (let y = 0; y < hdr.h; y++) {
    const f = raw[y * (stride + 1)];
    if (f > 4) return null;
    for (let i = 0; i < stride; i++) {
      const x = raw[y * (stride + 1) + 1 + i];
      const a = i >= bpp ? px[y * stride + i - bpp] : 0;
      const b = y > 0 ? px[(y - 1) * stride + i] : 0;
      const c = i >= bpp && y > 0 ? px[(y - 1) * stride + i - bpp] : 0;
      const p = a + b - c;
      const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      const pred = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f];
      px[y * stride + i] = (x + pred) & 0xff;
    }
  }
  const rgba = Buffer.alloc(hdr.w * hdr.h * 4);
  for (let y = 0; y < hdr.h; y++) {
    for (let x = 0; x < hdr.w; x++) {
      const q = y * stride;
      const out = (y * hdr.w + x) * 4;
      let r, g, b, al = 255;
      if (hdr.color === 3) {
        const per = 8 / hdr.depth;
        const i = (px[q + Math.floor(x / per)] >> ((per - 1 - (x % per)) * hdr.depth)) & ((1 << hdr.depth) - 1);
        if (i * 3 + 2 >= palette.length) return null;
        [r, g, b] = palette.subarray(i * 3, i * 3 + 3);
        if (trns && i < trns.length) al = trns[i];
      } else {
        const v = px.subarray(q + x * channels, q + x * channels + channels);
        [r, g, b] = channels >= 3 ? v : [v[0], v[0], v[0]];
        if (channels === 2 || channels === 4) al = v[channels - 1];
      }
      rgba[out] = r; rgba[out + 1] = g; rgba[out + 2] = b; rgba[out + 3] = al;
    }
  }
  return { w: hdr.w, h: hdr.h, rgba };
}

function decodeBmp(buf) {
  if (buf.length < 54 || buf.toString('latin1', 0, 2) !== 'BM') return null;
  const dib = buf.readUInt32LE(14);
  const w = buf.readInt32LE(18);
  const rawH = buf.readInt32LE(22);
  const h = Math.abs(rawH);
  const depth = buf.readUInt16LE(28);
  const colors = buf.readUInt32LE(46) || 256;
  if (dib < 40 || buf.readUInt16LE(26) !== 1 || buf.readUInt32LE(30) !== 0 || ![8, 24, 32].includes(depth) || !sideOk(w, h)) return null;
  const off = buf.readUInt32LE(10);
  const stride = Math.ceil((w * depth) / 32) * 4;
  const pal = 14 + dib;
  if (off + stride * h > buf.length || (depth === 8 && (colors > 256 || pal + colors * 4 > off))) return null;
  const rgba = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    const row = off + (rawH > 0 ? h - 1 - y : y) * stride; // positive height = bottom-up rows
    for (let x = 0; x < w; x++) {
      let p = row + (x * depth) / 8;
      if (depth === 8) {
        if (buf[p] >= colors) return null;
        p = pal + buf[p] * 4;
      }
      rgba.set([buf[p + 2], buf[p + 1], buf[p], 255], (y * w + x) * 4);
    }
  }
  return { w, h, rgba };
}

const sideOk = (w, h) => w >= 8 && h >= 8 && w <= MAX_SIDE && h <= MAX_SIDE;

// Box-filtered to 32x32, transparency over the emblem background.
function toEmblem({ w, h, rgba }) {
  return bmp((x, y) => {
    const [x0, y0] = [Math.floor((x * w) / SIZE), Math.floor((y * h) / SIZE)];
    const [x1, y1] = [Math.max(x0 + 1, Math.floor(((x + 1) * w) / SIZE)), Math.max(y0 + 1, Math.floor(((y + 1) * h) / SIZE))];
    const acc = [0, 0, 0];
    for (let sy = y0; sy < y1; sy++) {
      for (let sx = x0; sx < x1; sx++) {
        const o = (sy * w + sx) * 4;
        const a = rgba[o + 3] / 255;
        for (let i = 0; i < 3; i++) acc[i] += rgba[o + i] * a + BACKGROUND[i] * (1 - a);
      }
    }
    const n = (x1 - x0) * (y1 - y0);
    return acc.map((v) => Math.round(v / n));
  });
}

// { data: 32x32 BMP } or { error: message for the player }.
function prepareUpload(buf) {
  if (!buf || !buf.length) return { error: 'Choose an image file.' };
  if (buf.length > MAX_UPLOAD) return { error: `The image must be at most ${MAX_UPLOAD / 1024} KB.` };
  const img = decodePng(buf) || decodeBmp(buf);
  if (!img) return { error: `Use a PNG or BMP image, 8 to ${MAX_SIDE} pixels per side (32x32 looks best).` };
  return { data: toEmblem(img) };
}

module.exports = { GALLERY_SIZE, MAX_UPLOAD, galleryEmblem, clanEmblem, prepareUpload };
