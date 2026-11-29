import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const base = fileURLToPath(new URL('../', import.meta.url));
const load = async (p) => {
  const data = await readFile(path.join(base, p));
  return /\.(?:js|json|css|svg)$/.test(p)
    ? Buffer.from(data.toString('utf8').replaceAll('\r\n', '\n'))
    : data;
};
const screen = (await load('web/screen.js')).toString().replace(/^export /gm, '');
const script = (await load('widget/entry.js')).toString().replace('/* @shared-card */', () => screen);
const entries = [
  ['script.js', Buffer.from(script)],
  ['manifest.json', await load('widget/manifest.json')],
  ['i18n/ru.json', await load('widget/i18n/ru.json')],
  ['style.css', await load('web/style.css')],
];
for (const name of ['title-light.webp', 'title-light-still.webp', 'field.jpg', 'mark.svg'])
  entries.push([name, await load('web/' + name)]);
for (const name of (await readdir(path.join(base, 'widget/images'))).sort())
  entries.push(['images/' + name, await load('widget/images/' + name)]);
// Produce a flat widget ZIP with UTF-8 filenames, deterministic timestamps and no external dependencies.
const table = Array.from({ length: 256 }, (_, v) => {
  for (let i = 0; i < 8; i++) v = (v >>> 1) ^ (v & 1 ? 0xedb88320 : 0);
  return v >>> 0;
});
const local = [],
  central = [];
let offset = 0;
for (const [name, buf] of entries) {
  let crc = 0xffffffff;
  for (const byte of buf) crc = (crc >>> 8) ^ table[(crc ^ byte) & 255];
  crc = (crc ^ 0xffffffff) >>> 0;
  const n = Buffer.from(name),
    z = deflateRawSync(buf),
    record = Buffer.alloc(30);
  record.writeUInt32LE(0x04034b50);
  record.writeUInt16LE(20, 4);
  record.writeUInt16LE(0x800, 6);
  record.writeUInt16LE(8, 8);
  record.writeUInt16LE(33, 12);
  record.writeUInt32LE(crc, 14);
  record.writeUInt32LE(z.length, 18);
  record.writeUInt32LE(buf.length, 22);
  record.writeUInt16LE(n.length, 26);
  const c = Buffer.alloc(46);
  c.writeUInt32LE(0x02014b50);
  c.writeUInt16LE(20, 4);
  record.copy(c, 6, 4, 28);
  c.writeUInt32LE(offset, 42);
  local.push(record, n, z);
  central.push(c, n);
  offset += record.length + n.length + z.length;
}
const dir = Buffer.concat(central),
  end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50);
end.writeUInt16LE(entries.length, 8);
end.writeUInt16LE(entries.length, 10);
end.writeUInt32LE(dir.length, 12);
end.writeUInt32LE(offset, 16);
await mkdir(path.join(base, 'release'), { recursive: true });
await writeFile(path.join(base, 'release/widget.zip'), Buffer.concat([...local, dir, end]));
console.log(entries.length + ' файлов в release/widget.zip');
