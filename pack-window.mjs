// The Claw Log's 24-hour window, packed (src/windowPack.js) so the site downloads under
// half as much. Written only if it unpacks to exactly what went in; without it the site
// reads the plain file.
//
//   node pack-window.mjs <log-window.json> <out.json>

import { readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { packWindow, unpackWindow } from './src/windowPack.js';

const [from, to] = process.argv.slice(2);
const file = JSON.parse(readFileSync(from, 'utf8'));
// A pull with no value may leave the field out; packed, it says null.
const plain = { ...file, pulls: file.pulls.map((p) => ({ ...p, swapValue: p.swapValue ?? null, itemValue: p.itemValue ?? null })) };
const packed = JSON.stringify(packWindow(file));
if (!isDeepStrictEqual(unpackWindow(JSON.parse(packed)), plain)) {
  console.error('packed window differs from the plain one: not written');
  process.exit(1);
}
writeFileSync(to, packed);
console.log(`packed window: ${file.pulls.length} pulls, ${Math.round(packed.length / 1024)} KB`);
