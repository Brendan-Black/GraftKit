// Draws mac/icon.png, the desktop shortcut's icon: a pixel-art block of grass with a download arrow on it.
//   node mac/icon.ts
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

type Colour = readonly [number, number, number];
const CELLS = 32, SCALE = 16, SIDE = CELLS * SCALE;
const EDGE = 2, LAST = CELLS - 1 - EDGE; // the block's first and last cells
const OUTLINE: Colour = [43, 29, 18], WHITE: Colour = [255, 255, 255], SHADE: Colour = [214, 226, 236];
const GRASS: readonly Colour[] = [[106, 190, 62], [93, 174, 53], [122, 206, 74], [84, 160, 48]];
const DIRT: readonly Colour[] = [[146, 102, 68], [134, 92, 60], [158, 113, 77], [120, 81, 52]];

/** Speckles: scattered, but the same every time. */
const mix = (x: number, y: number) => { const n = Math.imul(x * 374761393 + y * 668265263, 1274126177); return ((n ^ (n >>> 13)) >>> 0); };
/** How far down the grass hangs in column x. */
const fringe = (x: number) => 9 + mix(x >> 1, 7) % 4;
/** Whether the arrow, or the tray it points into, covers a cell. */
const arrow = (x: number, y: number) => {
  const out = x < CELLS / 2 ? CELLS / 2 - 1 - x : x - CELLS / 2; // cells from the middle
  return (y >= 6 && y <= 13 && out <= 2) || (y >= 14 && y <= 20 && out <= 20 - y) || (y >= 23 && y <= 25 && out <= 7);
};

function cell(x: number, y: number): Colour | null {
  if (x < EDGE || x > LAST || y < EDGE || y > LAST) return null;
  const atX = x === EDGE || x === LAST, atY = y === EDGE || y === LAST;
  if (atX && atY) return null; // softened corners
  if (atX || atY) return OUTLINE;
  if (arrow(x, y)) return arrow(x, y + 1) ? WHITE : SHADE;
  for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]]) if (arrow(x + dx, y + dy)) return OUTLINE;
  const speckles = y <= fringe(x) ? GRASS : DIRT;
  const colour = speckles[mix(x >> 1, y >> 1) % speckles.length];
  const light = y === EDGE + 1 ? 24 : y === LAST - 1 ? -22 : 0;
  return [colour[0] + light, colour[1] + light, colour[2] + light];
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const length = Buffer.alloc(4), crc = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  crc.writeUInt32BE(zlib.crc32(body));
  return Buffer.concat([length, body, crc]);
}

const rows = Buffer.alloc(SIDE * (1 + SIDE * 4)); // each row starts with its filter, 0
for (let y = 0; y < SIDE; y++) {
  for (let x = 0; x < SIDE; x++) {
    const colour = cell(Math.floor(x / SCALE), Math.floor(y / SCALE));
    if (colour) rows.set([...colour, 255], y * (1 + SIDE * 4) + 1 + x * 4);
  }
}
const header = Buffer.alloc(13);
header.writeUInt32BE(SIDE, 0);
header.writeUInt32BE(SIDE, 4);
header.set([8, 6], 8); // 8 bits a channel, with transparency
const file = path.join(import.meta.dirname, 'icon.png');
fs.writeFileSync(file, Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(rows, { level: 9 })), chunk('IEND', Buffer.alloc(0))]));
console.log(`${file}: ${SIDE}x${SIDE}, ${fs.statSync(file).size} bytes`);
