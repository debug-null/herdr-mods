// Pure-JS ISO/IEC 18004 QR Code encoder (Byte mode, EC Level L, Versions 1-10).
// Zero external dependencies.

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

(function initGalois() {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

// EC Level L specifications for versions 1..10:
// [totalDataBytes, ecBytesPerBlock, group1Blocks, group1DataBytes, group2Blocks, group2DataBytes]
const VERSION_SPECS = [
  null,
  [19, 7, 1, 19, 0, 0],
  [34, 10, 1, 34, 0, 0],
  [55, 15, 1, 55, 0, 0],
  [80, 20, 1, 80, 0, 0],
  [108, 26, 1, 108, 0, 0],
  [136, 18, 2, 68, 0, 0],
  [156, 20, 2, 78, 0, 0],
  [194, 24, 2, 97, 0, 0],
  [232, 30, 2, 116, 0, 0],
  [274, 18, 2, 68, 2, 69],
];

const ALIGNMENT_CENTERS = [
  null,
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

const REMAINDER_BITS = [0, 0, 7, 7, 7, 7, 7, 0, 0, 0, 0];

function chooseVersion(byteLen) {
  for (let v = 1; v <= 10; v++) {
    const countBits = v <= 9 ? 8 : 16;
    const capacityBits = VERSION_SPECS[v][0] * 8;
    const neededBits = 4 + countBits + byteLen * 8;
    if (neededBits <= capacityBits) return v;
  }
  throw new Error(`QR payload too long (${byteLen} bytes, max 271 for Version 10-L)`);
}

function encodeDataCodewords(bytes, version) {
  const totalData = VERSION_SPECS[version][0];
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };

  // Mode indicator: Byte (0100)
  pushBits(0b0100, 4);
  // Character count indicator
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  // Data bytes
  for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);
  // Terminator (up to 4 zero bits)
  const capBits = totalData * 8;
  const termLen = Math.min(4, capBits - bits.length);
  pushBits(0, termLen);
  // Byte align
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = new Uint8Array(totalData);
  let idx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    codewords[idx++] = b;
  }
  // Pad codewords alternating 0xEC, 0x11
  const pads = [0xec, 0x11];
  let p = 0;
  while (idx < totalData) {
    codewords[idx++] = pads[p & 1];
    p++;
  }
  return codewords;
}

function buildFinalMessage(dataCodewords, version) {
  const [, ecLen, g1Count, g1Len, g2Count, g2Len] = VERSION_SPECS[version];
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;

  for (let i = 0; i < g1Count; i++) {
    const block = dataCodewords.slice(offset, offset + g1Len);
    offset += g1Len;
    dataBlocks.push(block);
    ecBlocks.push(rsComputeEc(block, ecLen));
  }
  for (let i = 0; i < g2Count; i++) {
    const block = dataCodewords.slice(offset, offset + g2Len);
    offset += g2Len;
    dataBlocks.push(block);
    ecBlocks.push(rsComputeEc(block, ecLen));
  }

  const out = [];
  const maxDataLen = Math.max(g1Len, g2Len);
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) out.push(block[i]);
    }
  }
  for (let i = 0; i < ecLen; i++) {
    for (const block of ecBlocks) {
      out.push(block[i]);
    }
  }
  return out;
}

function computeFormatBits(mask) {
  // EC Level L = 0b01
  const data = (0b01 << 3) | mask;
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if (rem & (1 << i)) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version) {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if (rem & (1 << i)) rem ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | rem;
}

function createMatrix(size) {
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));
  return { modules, reserved, size };
}

function setModule(grid, r, c, dark, isFunc = false) {
  if (r < 0 || c < 0 || r >= grid.size || c >= grid.size) return;
  grid.modules[r][c] = dark ? 1 : 0;
  if (isFunc) grid.reserved[r][c] = 1;
}

function placeFinder(grid, top, left) {
  for (let dr = -1; dr <= 7; dr++) {
    for (let dc = -1; dc <= 7; dc++) {
      const r = top + dr;
      const c = left + dc;
      if (r < 0 || c < 0 || r >= grid.size || c >= grid.size) continue;
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      const dark =
        inOuter &&
        (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
      setModule(grid, r, c, dark, true);
    }
  }
}

function placeAlignment(grid, cr, cc) {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
      setModule(grid, cr + dr, cc + dc, dark, true);
    }
  }
}

function placeFunctionPatterns(grid, version) {
  const s = grid.size;
  placeFinder(grid, 0, 0);
  placeFinder(grid, 0, s - 7);
  placeFinder(grid, s - 7, 0);

  // Timing patterns
  for (let i = 8; i < s - 8; i++) {
    setModule(grid, 6, i, i % 2 === 0, true);
    setModule(grid, i, 6, i % 2 === 0, true);
  }

  // Alignment patterns
  const centers = ALIGNMENT_CENTERS[version];
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === centers.length - 1) || (i === centers.length - 1 && j === 0)) {
        continue;
      }
      placeAlignment(grid, centers[i], centers[j]);
    }
  }

  // Reserve format info areas
  for (let i = 0; i <= 8; i++) {
    if (!grid.reserved[8][i]) setModule(grid, 8, i, false, true);
    if (!grid.reserved[i][8]) setModule(grid, i, 8, false, true);
  }
  for (let i = 0; i < 8; i++) {
    setModule(grid, 8, s - 1 - i, false, true);
  }
  for (let i = 0; i < 7; i++) {
    setModule(grid, s - 1 - i, 8, false, true);
  }

  // Dark module
  setModule(grid, 4 * version + 9, 8, true, true);

  // Version info for v >= 7
  if (version >= 7) {
    const bits = computeVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = (i % 3) + s - 11;
      setModule(grid, a, b, dark, true);
      setModule(grid, b, a, dark, true);
    }
  }
}

function placeFormatBits(grid, mask) {
  const s = grid.size;
  const bits = computeFormatBits(mask);
  const bitAt = (i) => ((bits >>> i) & 1) === 1;

  // Around top-left finder
  for (let i = 0; i <= 5; i++) setModule(grid, 8, i, bitAt(14 - i), true);
  setModule(grid, 8, 7, bitAt(8), true);
  setModule(grid, 8, 8, bitAt(7), true);
  setModule(grid, 7, 8, bitAt(6), true);
  for (let i = 0; i <= 5; i++) setModule(grid, 5 - i, 8, bitAt(5 - i), true);

  // Bottom-left vertical (bits 14..8) & top-right horizontal (bits 7..0)
  for (let i = 0; i <= 6; i++) setModule(grid, s - 1 - i, 8, bitAt(14 - i), true);
  for (let i = 0; i <= 7; i++) setModule(grid, 8, s - 8 + i, bitAt(7 - i), true);
}

function placeDataBits(grid, codewords, version) {
  const s = grid.size;
  const bits = [];
  for (const cw of codewords) {
    for (let b = 7; b >= 0; b--) bits.push((cw >>> b) & 1);
  }
  const rem = REMAINDER_BITS[version];
  for (let i = 0; i < rem; i++) bits.push(0);

  let bitIdx = 0;
  let upward = true;
  for (let right = s - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < s; step++) {
      const r = upward ? s - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (grid.reserved[r][c]) continue;
        grid.modules[r][c] = bitIdx < bits.length ? bits[bitIdx++] : 0;
      }
    }
    upward = !upward;
  }
}

function maskMatches(mask, r, c) {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function penaltyScore(modules, size) {
  let score = 0;

  // Rule 1: 5+ consecutive same-color modules in rows/cols
  const checkLine = (get) => {
    let runColor = get(0);
    let runLen = 1;
    for (let i = 1; i < size; i++) {
      const val = get(i);
      if (val === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = val;
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  };
  for (let r = 0; r < size; r++) checkLine((c) => modules[r][c]);
  for (let c = 0; c < size; c++) checkLine((r) => modules[r][c]);

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        score += 3;
      }
    }
  }

  // Rule 3: finder-like patterns 1:1:3:1:1 with 4 light modules on either side
  const isPat = (get, start) => {
    const p1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
    const p2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
    let m1 = true;
    let m2 = true;
    for (let i = 0; i < 11; i++) {
      const v = get(start + i);
      if (v !== p1[i]) m1 = false;
      if (v !== p2[i]) m2 = false;
      if (!m1 && !m2) return false;
    }
    return true;
  };
  for (let r = 0; r < size; r++) {
    for (let c = 0; c <= size - 11; c++) {
      if (isPat((i) => modules[r][i], c)) score += 40;
    }
  }
  for (let c = 0; c < size; c++) {
    for (let r = 0; r <= size - 11; r++) {
      if (isPat((i) => modules[i][c], r)) score += 40;
    }
  }

  // Rule 4: dark module balance
  let dark = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) dark += modules[r][c];
  }
  const total = size * size;
  const pct = (dark * 100) / total;
  const k = Math.floor(Math.abs(pct - 50) / 5);
  score += k * 10;
  return score;
}

export function encodeQr(text) {
  const bytes = Buffer.from(String(text), "utf8");
  const version = chooseVersion(bytes.length);
  const size = version * 4 + 17;
  const dataCodewords = encodeDataCodewords(bytes, version);
  const finalCodewords = buildFinalMessage(dataCodewords, version);

  const base = createMatrix(size);
  placeFunctionPatterns(base, version);
  placeDataBits(base, finalCodewords, version);

  let bestMask = 0;
  let bestScore = Infinity;
  let bestModules = null;

  for (let mask = 0; mask < 8; mask++) {
    const candidate = {
      size,
      reserved: base.reserved,
      modules: base.modules.map((row) => Uint8Array.from(row)),
    };
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!candidate.reserved[r][c] && maskMatches(mask, r, c)) {
          candidate.modules[r][c] ^= 1;
        }
      }
    }
    placeFormatBits(candidate, mask);
    const sc = penaltyScore(candidate.modules, size);
    if (sc < bestScore) {
      bestScore = sc;
      bestMask = mask;
      bestModules = candidate.modules;
    }
  }

  return {
    version,
    size,
    mask: bestMask,
    modules: bestModules.map((row) => Array.from(row, (v) => v === 1)),
  };
}

export function qrToRuns(matrix) {
  const rows = matrix.modules.map((row) => {
    const runs = [];
    let x = 0;
    while (x < row.length) {
      if (!row[x]) {
        x++;
        continue;
      }
      const start = x;
      while (x < row.length && row[x]) x++;
      runs.push([start, x - start]);
    }
    return runs;
  });
  return { size: matrix.size, rows };
}

export function qrToSvg(matrix, quietZone = 4) {
  const total = matrix.size + quietZone * 2;
  const parts = [];
  for (let r = 0; r < matrix.size; r++) {
    const row = matrix.modules[r];
    let c = 0;
    while (c < row.length) {
      if (!row[c]) {
        c++;
        continue;
      }
      const start = c;
      while (c < row.length && row[c]) c++;
      parts.push(`M${start + quietZone},${r + quietZone}h${c - start}v1h-${c - start}z`);
    }
  }
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges">`,
    `<rect width="${total}" height="${total}" fill="#ffffff"/>`,
    `<path d="${parts.join("")}" fill="#000000"/>`,
    `</svg>`,
  ].join("");
}
