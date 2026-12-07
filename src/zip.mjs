import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(d = new Date()) {
  const yr = Math.max(1980, d.getFullYear());
  const date = ((yr - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  return { date, time };
}

export async function walkFiles(dir, { exclude = null } = {}) {
  const root = resolve(dir);
  const out = [];
  async function visit(cur) {
    const entries = await readdir(cur, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const full = join(cur, ent.name);
      const rel = relative(root, full).replace(/\\/g, '/');
      if (exclude && exclude(rel, ent.isDirectory())) continue;
      if (ent.isDirectory()) await visit(full);
      else if (ent.isFile()) out.push({ full, rel });
    }
  }
  await visit(root);
  return out;
}

/**
 * Pure Node PKZIP writer with UTF-8 flag (0x0800) and forward-slash '/' root paths.
 */
export async function createZipFromEntries(entries, outZipPath) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const item of entries) {
    const cleanName = String(item.name || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanName || cleanName.includes('..')) throw new Error(`Invalid ZIP entry name: ${item.name}`);
    const data = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data);
    const nameBuf = Buffer.from(cleanName, 'utf8');
    const crc = crc32(data);
    const compressed = data.length > 0 ? deflateRawSync(data, { level: 6 }) : data;
    const useDeflate = compressed.length < data.length;
    const payload = useDeflate ? compressed : data;
    const method = useDeflate ? 8 : 0;
    const { date, time } = dosDateTime(item.mtime ? new Date(item.mtime) : new Date());
    const flags = 0x0800; // UTF-8 filename encoding

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(flags, 6);
    localHdr.writeUInt16LE(method, 8);
    localHdr.writeUInt16LE(time, 10);
    localHdr.writeUInt16LE(date, 12);
    localHdr.writeUInt32LE(crc, 14);
    localHdr.writeUInt32LE(payload.length, 18);
    localHdr.writeUInt32LE(data.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);

    locals.push(localHdr, nameBuf, payload);

    const centralHdr = Buffer.alloc(46);
    centralHdr.writeUInt32LE(0x02014b50, 0);
    centralHdr.writeUInt16LE(20, 4);
    centralHdr.writeUInt16LE(20, 6);
    centralHdr.writeUInt16LE(flags, 8);
    centralHdr.writeUInt16LE(method, 10);
    centralHdr.writeUInt16LE(time, 12);
    centralHdr.writeUInt16LE(date, 14);
    centralHdr.writeUInt32LE(crc, 16);
    centralHdr.writeUInt32LE(payload.length, 20);
    centralHdr.writeUInt32LE(data.length, 24);
    centralHdr.writeUInt16LE(nameBuf.length, 28);
    centralHdr.writeUInt16LE(0, 30);
    centralHdr.writeUInt16LE(0, 32);
    centralHdr.writeUInt16LE(0, 34);
    centralHdr.writeUInt16LE(0, 36);
    centralHdr.writeUInt32LE(0, 38);
    centralHdr.writeUInt32LE(offset, 42);

    centrals.push(centralHdr, nameBuf);
    offset += localHdr.length + nameBuf.length + payload.length;
  }

  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  await mkdir(dirname(resolve(outZipPath)), { recursive: true });
  const finalBuf = Buffer.concat([...locals, cdBuf, eocd]);
  await writeFile(outZipPath, finalBuf);
  return { entries: entries.length, bytes: finalBuf.length };
}

export async function createZipFromDir(srcDir, outZipPath, { exclude = null } = {}) {
  const files = await walkFiles(srcDir, { exclude });
  const entries = [];
  for (const f of files) {
    entries.push({ name: f.rel, data: await readFile(f.full) });
  }
  return createZipFromEntries(entries, outZipPath);
}

/**
 * Pure Node PKZIP reader/verifier (reads central directory & optionally extracts payload).
 */
export async function listZipEntries(zipPath, { withData = false } = {}) {
  const buf = await readFile(zipPath);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocdOffset = i; break; }
  }
  if (eocdOffset < 0) throw new Error(`Invalid ZIP (EOCD not found): ${zipPath}`);

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const items = [];
  let p = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error(`Corrupt ZIP central header at ${p}`);
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const uncompSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    let data = null;
    if (withData) {
      const lNameLen = buf.readUInt16LE(localOff + 26);
      const lExtraLen = buf.readUInt16LE(localOff + 28);
      const start = localOff + 30 + lNameLen + lExtraLen;
      const raw = buf.subarray(start, start + compSize);
      data = method === 8 ? inflateRawSync(raw) : Buffer.from(raw);
    }
    items.push({ name, flags, method, crc, compSize, uncompSize, data });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return items;
}
