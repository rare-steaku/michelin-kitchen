const QR_VERSIONS = [
  null,
  { L: [7, 1, 19, 0, 0], M: [10, 1, 16, 0, 0], align: [] },
  { L: [10, 1, 34, 0, 0], M: [16, 1, 28, 0, 0], align: [6, 18] },
  { L: [15, 1, 55, 0, 0], M: [26, 1, 44, 0, 0], align: [6, 22] },
  { L: [20, 1, 80, 0, 0], M: [18, 2, 32, 0, 0], align: [6, 26] },
  { L: [26, 1, 108, 0, 0], M: [24, 2, 43, 0, 0], align: [6, 30] },
  { L: [18, 2, 68, 0, 0], M: [16, 4, 27, 0, 0], align: [6, 34] },
  { L: [20, 2, 78, 0, 0], M: [18, 4, 31, 0, 0], align: [6, 22, 38] },
  { L: [24, 2, 97, 0, 0], M: [22, 2, 38, 2, 39], align: [6, 24, 42] },
  { L: [30, 2, 116, 0, 0], M: [22, 3, 36, 2, 37], align: [6, 26, 46] },
  { L: [18, 2, 68, 2, 69], M: [26, 4, 43, 1, 44], align: [6, 28, 50] }
];

const QR_GF_EXP = new Uint8Array(512);
const QR_GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    QR_GF_EXP[i] = x;
    QR_GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) QR_GF_EXP[i] = QR_GF_EXP[i - 255];
})();

function qrToUtf8Bytes(str) {
  return Array.from(Buffer.from(String(str || ""), "utf8"));
}

function qrGfMul(a, b) {
  return (a === 0 || b === 0) ? 0 : QR_GF_EXP[QR_GF_LOG[a] + QR_GF_LOG[b]];
}

function qrRsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const root = QR_GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= qrGfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function qrRsCompute(data, ecCount) {
  const gen = qrRsGenerator(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    for (let j = 0; j < ecCount - 1; j++) rem[j] = rem[j + 1];
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) rem[j] ^= qrGfMul(gen[j + 1], factor);
    }
  }
  return Array.from(rem);
}

function qrFormatBits(ecLevel, maskId) {
  const ecCode = ecLevel === "L" ? 1 : 0;
  const data = (ecCode << 3) | (maskId & 7);
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function qrVersionBits(version) {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >> i) & 1) rem ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | rem;
}

function qrPickVersion(byteLen, preferredEc) {
  const levels = preferredEc === "L" ? ["L"] : ["M", "L"];
  for (const lvl of levels) {
    for (let v = 1; v <= 10; v++) {
      const spec = QR_VERSIONS[v][lvl];
      const totalDataCw = spec[1] * spec[2] + spec[3] * spec[4];
      const countBits = v <= 9 ? 8 : 16;
      const capacityBytes = Math.floor((totalDataCw * 8 - 4 - countBits) / 8);
      if (byteLen <= capacityBytes) {
        return { version: v, ecLevel: lvl, spec, totalDataCw };
      }
    }
  }
  throw new Error(`QR payload too long (${byteLen} bytes exceeds Version 10-L 271-byte limit).`);
}

function qrBuildCodewords(bytes, version, spec, totalDataCw) {
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };
  pushBits(4, 4);
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);
  const totalBits = totalDataCw * 8;
  const termLen = Math.min(4, totalBits - bits.length);
  for (let i = 0; i < termLen; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataCw = [];
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let j = 0; j < 8; j++) val = (val << 1) | bits[i + j];
    dataCw.push(val);
  }
  let padToggle = 0;
  while (dataCw.length < totalDataCw) {
    dataCw.push(padToggle === 0 ? 0xec : 0x11);
    padToggle ^= 1;
  }

  const [ecPerBlock, g1Count, g1Data, g2Count, g2Data] = spec;
  const blocks = [];
  let offset = 0;
  for (let i = 0; i < g1Count; i++) {
    const slice = dataCw.slice(offset, offset + g1Data);
    offset += g1Data;
    blocks.push({ data: slice, ec: qrRsCompute(slice, ecPerBlock) });
  }
  for (let i = 0; i < g2Count; i++) {
    const slice = dataCw.slice(offset, offset + g2Data);
    offset += g2Data;
    blocks.push({ data: slice, ec: qrRsCompute(slice, ecPerBlock) });
  }

  const maxData = Math.max(g1Data, g2Data);
  const finalCw = [];
  for (let i = 0; i < maxData; i++) {
    for (const blk of blocks) {
      if (i < blk.data.length) finalCw.push(blk.data[i]);
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const blk of blocks) finalCw.push(blk.ec[i]);
  }
  return finalCw;
}

function qrMaskBit(maskId, r, c) {
  if (maskId === 0) return (r + c) % 2 === 0;
  if (maskId === 1) return r % 2 === 0;
  if (maskId === 2) return c % 3 === 0;
  if (maskId === 3) return (r + c) % 3 === 0;
  if (maskId === 4) return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
  if (maskId === 5) return ((r * c) % 2) + ((r * c) % 3) === 0;
  if (maskId === 6) return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
  return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
}

function qrDrawFormat(grid, size, ecLevel, maskId) {
  const fmt = qrFormatBits(ecLevel, maskId);
  const c1 = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]
  ];
  const c2 = [
    [size - 1, 8], [size - 2, 8], [size - 3, 8], [size - 4, 8], [size - 5, 8], [size - 6, 8], [size - 7, 8],
    [8, size - 8], [8, size - 7], [8, size - 6], [8, size - 5], [8, size - 4], [8, size - 3], [8, size - 2], [8, size - 1]
  ];
  for (let i = 0; i < 15; i++) {
    const bit = (fmt >> (14 - i)) & 1;
    grid[c1[i][0]][c1[i][1]] = bit;
    grid[c2[i][0]][c2[i][1]] = bit;
  }
}

function qrScoreLine(line) {
  let pen = 0;
  let run = 1;
  for (let i = 1; i < line.length; i++) {
    if (line[i] === line[i - 1]) run += 1;
    else {
      if (run >= 5) pen += 3 + (run - 5);
      run = 1;
    }
  }
  if (run >= 5) pen += 3 + (run - 5);
  for (let i = 0; i <= line.length - 11; i++) {
    const a = line[i] === 1 && line[i + 1] === 0 && line[i + 2] === 1 && line[i + 3] === 1 && line[i + 4] === 1 && line[i + 5] === 0 && line[i + 6] === 1 && line[i + 7] === 0 && line[i + 8] === 0 && line[i + 9] === 0 && line[i + 10] === 0;
    const b = line[i] === 0 && line[i + 1] === 0 && line[i + 2] === 0 && line[i + 3] === 0 && line[i + 4] === 1 && line[i + 5] === 0 && line[i + 6] === 1 && line[i + 7] === 1 && line[i + 8] === 1 && line[i + 9] === 0 && line[i + 10] === 1;
    if (a || b) pen += 40;
  }
  return pen;
}

function qrPenalty(grid, size) {
  let pen = 0;
  let dark = 0;
  const colBuf = new Array(size);
  for (let r = 0; r < size; r++) {
    pen += qrScoreLine(grid[r]);
    for (let c = 0; c < size; c++) {
      if (grid[r][c]) dark += 1;
      if (r < size - 1 && c < size - 1) {
        const v = grid[r][c];
        if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) pen += 3;
      }
    }
  }
  for (let c = 0; c < size; c++) {
    for (let r = 0; r < size; r++) colBuf[r] = grid[r][c];
    pen += qrScoreLine(colBuf);
  }
  const pct = (dark * 100) / (size * size);
  pen += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return pen;
}

export function encodeQrMatrix(text, { ecLevel = "M" } = {}) {
  const bytes = qrToUtf8Bytes(text);
  const { version, ecLevel: chosenEc, spec, totalDataCw } = qrPickVersion(bytes.length, ecLevel);
  const size = 17 + 4 * version;
  const base = Array.from({ length: size }, () => new Uint8Array(size));
  const fnMask = Array.from({ length: size }, () => new Uint8Array(size));

  const setFn = (r, c, val) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    base[r][c] = val ? 1 : 0;
    fnMask[r][c] = 1;
  };

  const drawFinder = (tr, tc) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = tr + dr;
        const c = tc + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inside = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark = inside && (Math.max(Math.abs(dr - 3), Math.abs(dc - 3)) === 3 || Math.max(Math.abs(dr - 3), Math.abs(dc - 3)) <= 1);
        setFn(r, c, dark ? 1 : 0);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  for (let i = 8; i < size - 8; i++) {
    setFn(6, i, i % 2 === 0 ? 1 : 0);
    setFn(i, 6, i % 2 === 0 ? 1 : 0);
  }

  const align = QR_VERSIONS[version].align;
  for (let i = 0; i < align.length; i++) {
    for (let j = 0; j < align.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0)) continue;
      const cr = align[i];
      const cc = align[j];
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setFn(cr + dr, cc + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1 ? 1 : 0);
        }
      }
    }
  }

  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFn(8, i, 0);
      setFn(i, 8, 0);
    }
  }
  for (let i = size - 8; i < size; i++) {
    setFn(8, i, 0);
    setFn(i, 8, 0);
  }
  setFn(size - 8, 8, 1);

  if (version >= 7) {
    const verBits = qrVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = (verBits >> i) & 1;
      const a = Math.floor(i / 3);
      const b = (size - 11) + (i % 3);
      setFn(b, a, bit);
      setFn(a, b, bit);
    }
  }

  const codewords = qrBuildCodewords(bytes, version, spec, totalDataCw);
  const bitStream = [];
  for (const cw of codewords) {
    for (let b = 7; b >= 0; b--) bitStream.push((cw >> b) & 1);
  }

  let bitIdx = 0;
  let dirUp = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1;
    for (let step = 0; step < size; step++) {
      const row = dirUp ? (size - 1 - step) : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = col - dx;
        if (!fnMask[row][c]) {
          base[row][c] = bitIdx < bitStream.length ? bitStream[bitIdx] : 0;
          bitIdx += 1;
        }
      }
    }
    dirUp = !dirUp;
  }

  let bestMask = 0;
  let bestScore = Infinity;
  let bestGrid = null;
  for (let maskId = 0; maskId < 8; maskId++) {
    const candidate = base.map((row, r) => row.map((val, c) => (!fnMask[r][c] && qrMaskBit(maskId, r, c)) ? (val ^ 1) : val));
    qrDrawFormat(candidate, size, chosenEc, maskId);
    const score = qrPenalty(candidate, size);
    if (score < bestScore) {
      bestScore = score;
      bestMask = maskId;
      bestGrid = candidate;
    }
  }

  return {
    version,
    size,
    ecLevel: chosenEc,
    mask: bestMask,
    modules: bestGrid.map((r) => Array.from(r))
  };
}

export function generateQrSvg(text, { ecLevel = "M", margin = 4, dark = "#111111", light = "#ffffff", size = 200, label = "Pairing QR Code" } = {}) {
  const qr = encodeQrMatrix(text, { ecLevel });
  const total = qr.size + margin * 2;
  const parts = [];
  for (let r = 0; r < qr.size; r++) {
    let c = 0;
    while (c < qr.size) {
      if (qr.modules[r][c]) {
        const start = c;
        while (c < qr.size && qr.modules[r][c]) c += 1;
        parts.push(`M${start + margin} ${r + margin}h${c - start}v1h-${c - start}z`);
      } else {
        c += 1;
      }
    }
  }
  const safeLabel = String(label || "QR Code").replace(/[<>\x22&]/g, "");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${size}" height="${size}" role="img" aria-label="${safeLabel}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="${light}"/><path d="${parts.join("")}" fill="${dark}"/></svg>`;
  return { ...qr, margin, viewBoxSize: total, svg };
}
