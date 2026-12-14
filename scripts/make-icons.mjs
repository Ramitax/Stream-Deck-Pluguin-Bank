/**
 * Generates the plugin icons as PNG files (no dependencies): a small software rasterizer plus a
 * minimal PNG encoder (zlib + CRC32) from the Node standard library.
 *
 *   node scripts/make-icons.mjs
 *
 * Art: a dark card shape with a red accent and two light "date" bars, supersampled 4x so the
 * rounded corners stay smooth at every size.
 */
import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";

const PLUGIN_DIR = path.resolve("com.ramiro.santandercards.sdPlugin");
const SS = 4;

const SURFACE = [0x17, 0x17, 0x1c, 255];
const ACCENT = [0xec, 0x00, 0x00, 255];
const LIGHT = [0xe9, 0xe9, 0xee, 255];
const CHIP = [0x5a, 0x5d, 0x66, 255];

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let crc = -1;
  for (let index = 0; index < buffer.length; index += 1) {
    crc = CRC_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ -1) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // color type: RGBA
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function createCanvas(size) {
  const dim = size * SS;
  return { size, dim, data: Buffer.alloc(dim * dim * 4, 0) };
}

/** Source-over blend of one supersampled pixel. */
function blend(canvas, x, y, color) {
  if (x < 0 || y < 0 || x >= canvas.dim || y >= canvas.dim) {
    return;
  }
  const alpha = color[3] / 255;
  if (alpha === 0) {
    return;
  }
  const index = (y * canvas.dim + x) * 4;
  const destinationAlpha = canvas.data[index + 3] / 255;
  const outAlpha = alpha + destinationAlpha * (1 - alpha);
  for (let channel = 0; channel < 3; channel += 1) {
    const source = color[channel] * alpha;
    const destination = canvas.data[index + channel] * destinationAlpha * (1 - alpha);
    canvas.data[index + channel] = Math.round((source + destination) / (outAlpha === 0 ? 1 : outAlpha));
  }
  canvas.data[index + 3] = Math.round(outAlpha * 255);
}

function fillRoundedRect(canvas, x, y, width, height, radius, color) {
  const left = Math.floor(x);
  const top = Math.floor(y);
  const right = Math.ceil(x + width);
  const bottom = Math.ceil(y + height);
  const innerLeft = x + radius;
  const innerRight = x + width - radius;
  const innerTop = y + radius;
  const innerBottom = y + height - radius;

  for (let py = top; py < bottom; py += 1) {
    const cy = Math.min(Math.max(py + 0.5, innerTop), innerBottom);
    for (let px = left; px < right; px += 1) {
      const cx = Math.min(Math.max(px + 0.5, innerLeft), innerRight);
      const dx = px + 0.5 - cx;
      const dy = py + 0.5 - cy;
      const insideBody =
        (px + 0.5 >= x && px + 0.5 <= x + width && py + 0.5 >= innerTop && py + 0.5 <= innerBottom) ||
        (py + 0.5 >= y && py + 0.5 <= y + height && px + 0.5 >= innerLeft && px + 0.5 <= innerRight);
      if (insideBody || dx * dx + dy * dy <= radius * radius) {
        blend(canvas, px, py, color);
      }
    }
  }
}

/** Averages the supersampled buffer down, using premultiplied alpha to keep edges clean. */
function downsample(canvas) {
  const { size, dim, data } = canvas;
  const out = Buffer.alloc(size * size * 4);
  const samples = SS * SS;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let red = 0;
      let green = 0;
      let blue = 0;
      let alpha = 0;
      for (let dy = 0; dy < SS; dy += 1) {
        for (let dx = 0; dx < SS; dx += 1) {
          const source = ((y * SS + dy) * dim + (x * SS + dx)) * 4;
          const a = data[source + 3] / 255;
          red += data[source] * a;
          green += data[source + 1] * a;
          blue += data[source + 2] * a;
          alpha += a;
        }
      }
      const outIndex = (y * size + x) * 4;
      if (alpha > 0) {
        out[outIndex] = Math.round(red / alpha);
        out[outIndex + 1] = Math.round(green / alpha);
        out[outIndex + 2] = Math.round(blue / alpha);
      }
      out[outIndex + 3] = Math.round((alpha / samples) * 255);
    }
  }
  return out;
}

function paint(size) {
  const canvas = createCanvas(size);
  const unit = canvas.dim;

  const margin = unit * 0.085;
  const cardX = margin;
  const cardY = unit * 0.2;
  const cardWidth = unit - margin * 2;
  const cardHeight = unit * 0.6;
  const radius = unit * 0.075;

  // The card: dark body, red accent band at the bottom, a chip and two light "date" bars.
  fillRoundedRect(canvas, cardX, cardY, cardWidth, cardHeight, radius, SURFACE);
  fillRoundedRect(canvas, cardX, cardY + cardHeight - unit * 0.09, cardWidth, unit * 0.09, radius, ACCENT);
  fillRoundedRect(canvas, cardX + cardWidth * 0.08, cardY + cardHeight * 0.18, cardWidth * 0.2, cardHeight * 0.22, unit * 0.02, CHIP);
  fillRoundedRect(canvas, cardX + cardWidth * 0.08, cardY + cardHeight * 0.58, cardWidth * 0.55, cardHeight * 0.08, unit * 0.025, LIGHT);
  fillRoundedRect(canvas, cardX + cardWidth * 0.08, cardY + cardHeight * 0.74, cardWidth * 0.38, cardHeight * 0.08, unit * 0.025, LIGHT);

  return encodePng(size, size, downsample(canvas));
}

const outputs = [
  { file: "imgs/plugin/category.png", size: 256 },
  { file: "imgs/plugin/category@2x.png", size: 512 },
  { file: "imgs/plugin/icon.png", size: 256 },
  { file: "imgs/plugin/icon@2x.png", size: 512 },
  { file: "imgs/key-default.png", size: 144 },
  { file: "imgs/key-default@2x.png", size: 288 },
];

for (const { file, size } of outputs) {
  const target = path.join(PLUGIN_DIR, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const png = paint(size);
  await fs.writeFile(target, png);
  const stats = await fs.stat(target);
  console.log(`${file} ${size}x${size} ${stats.size} bytes`);
}
