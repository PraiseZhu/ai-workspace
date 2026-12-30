import { deflateSync } from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FIXTURES_DIR = dirname(fileURLToPath(import.meta.url));
export const SKILL_ROOT = resolve(FIXTURES_DIR, '..', '..');
export const VS_BIN = join(SKILL_ROOT, 'scripts', 'vs.mjs');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

// Synthesize a minimal valid PNG header with exact width & height (plus optional unique payload).
export function makeSyntheticPng(width, height, tag = '') {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const textChunk = tag ? pngChunk('tEXt', Buffer.from(`Tag\0${tag}`, 'utf8')) : Buffer.alloc(0);
  const idat = pngChunk('IDAT', deflateSync(Buffer.alloc((1 + width * 3) * height), { level: 1 }));
  const iend = pngChunk('IEND', Buffer.alloc(0));
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), textChunk, idat, iend]);
}

export function writeSyntheticPng(filePath, width, height, tag = '') {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, makeSyntheticPng(width, height, tag));
  return filePath;
}

// 发给用户拍板的关卡（g0/g2/g3/budget）请求必须带画面：夹具统一放一张合成预览图。
export const FIXTURE_PREVIEW = 'review/fixture-preview.png';
export function writeFixturePreview(filmDir, rel = FIXTURE_PREVIEW) {
  writeSyntheticPng(join(filmDir, rel), 64, 36, 'fixture-preview');
  return rel;
}

// 合成视频文件：带 MP4/MOV 的 ftyp 文件头，后面跟可区分的内容。
export function makeSyntheticVideo(text) {
  return Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from('ftypqt  ', 'latin1'), Buffer.from(String(text), 'utf8')]);
}

export function createTempEnv(prefix = 'vs-test-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const stateDir = join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  return {
    root,
    stateDir,
    env: {
      ...process.env,
      VIDEO_STUDIO_STATE_DIR: stateDir,
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export function runVs(args, env = process.env) {
  return spawnSync(process.execPath, [VS_BIN, ...args], {
    cwd: SKILL_ROOT,
    env,
    encoding: 'utf8',
  });
}
