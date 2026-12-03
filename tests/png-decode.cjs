'use strict';
/*
 * 極簡 PNG 解碼器（僅供測試稽核用，不進生產路徑）。
 *
 * 為什麼自己寫：本專案零執行時依賴（package.json 的 dependencies 是空的），
 * 而幾何稽核需要逐像素驗證「四工具是否真的畫出來了」——
 * 這比肉眼看圖可靠，也能在 CI 跑。
 *
 * 支援範圍：8-bit 的 colorType 0 / 2 / 6（本專案 lib/png.js 產出 colorType 2）。
 * 不支援 16-bit、調色盤、interlace —— 遇到就明確 throw。
 * 稽核工具最怕的不是「做不到」，而是「解出一個看起來合理的錯圖」。
 */
const fs = require('fs');
const zlib = require('zlib');

function decodePNG(buf) {
  let p = 8;
  let w = 0; let h = 0; let bitDepth = 0; let colorType = 0;
  const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p); p += 4;
    const type = buf.toString('ascii', p, p + 4); p += 4;
    const data = buf.slice(p, p + len); p += len;
    p += 4; // crc
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (bitDepth !== 8) throw new Error('只支援 8-bit, got ' + bitDepth);
  const channels = colorType === 2 ? 3 : colorType === 6 ? 4 : colorType === 0 ? 1 : -1;
  if (channels < 0) throw new Error('不支援 colorType ' + colorType);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * channels;
  const out = Buffer.alloc(w * h * 3);
  let prev = Buffer.alloc(stride);
  let off = 0;
  for (let y = 0; y < h; y += 1) {
    const filter = raw[off]; off += 1;
    const line = Buffer.from(raw.slice(off, off + stride)); off += stride;
    for (let x = 0; x < stride; x += 1) {
      const a = x >= channels ? line[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let v = line[x];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) {
        const pp = a + b - c;
        const pa = Math.abs(pp - a); const pb = Math.abs(pp - b); const pc = Math.abs(pp - c);
        const pr = (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
        v = (v + pr) & 0xff;
      }
      line[x] = v;
    }
    for (let x = 0; x < w; x += 1) {
      const si = x * channels; const di = (y * w + x) * 3;
      if (channels === 1) { out[di] = line[si]; out[di + 1] = line[si]; out[di + 2] = line[si]; }
      else { out[di] = line[si]; out[di + 1] = line[si + 1]; out[di + 2] = line[si + 2]; }
    }
    prev = line;
  }
  return { width: w, height: h, px: out };
}


module.exports={decodePNG};
