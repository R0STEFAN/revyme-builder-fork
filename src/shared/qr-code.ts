// qr-code.ts — Zero-dependency ISO/IEC 18004 Byte-mode QR code matrix generator (Versions 1–6, EC Level L).

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

(() => {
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

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(ecCount: number): number[] {
  let poly = [1];
  for (let i = 0; i < ecCount; i++) {
    const next = new Array<number>(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data: number[], ecCount: number): number[] {
  const gen = rsGeneratorPoly(ecCount);
  const res = new Array<number>(data.length + ecCount).fill(0);
  for (let i = 0; i < data.length; i++) res[i] = data[i];
  for (let i = 0; i < data.length; i++) {
    const coef = res[i];
    if (coef !== 0) {
      for (let j = 0; j < gen.length; j++) {
        res[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  return res.slice(data.length);
}

interface VersionSpec {
  version: number;
  size: number;
  dataCodewords: number;
  ecPerBlock: number;
  blocks: number[]; // data codeword count per block
  alignmentCoords: number[];
}

// ISO/IEC 18004 Table 9 — EC Level L, Versions 1–6 (up to 134 bytes in Byte mode)
const VERSION_SPECS_L: VersionSpec[] = [
  { version: 1, size: 21, dataCodewords: 19, ecPerBlock: 7, blocks: [19], alignmentCoords: [] },
  { version: 2, size: 25, dataCodewords: 34, ecPerBlock: 10, blocks: [34], alignmentCoords: [6, 18] },
  { version: 3, size: 29, dataCodewords: 55, ecPerBlock: 15, blocks: [55], alignmentCoords: [6, 22] },
  { version: 4, size: 33, dataCodewords: 80, ecPerBlock: 20, blocks: [80], alignmentCoords: [6, 26] },
  { version: 5, size: 37, dataCodewords: 108, ecPerBlock: 26, blocks: [108], alignmentCoords: [6, 30] },
  { version: 6, size: 41, dataCodewords: 136, ecPerBlock: 18, blocks: [68, 68], alignmentCoords: [6, 34] },
];

const REMAINDER_BITS = [0, 0, 7, 7, 7, 7, 7];

function encodeUtf8Bytes(text: string): number[] {
  return Array.from(new TextEncoder().encode(text));
}

function buildCodewords(bytes: number[], spec: VersionSpec): number[] {
  const bitBuffer: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) {
      bitBuffer.push((val >>> i) & 1);
    }
  };

  // Mode indicator: 0100 (Byte mode)
  pushBits(0b0100, 4);
  // Character count (8 bits for versions 1–9)
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);

  const totalDataBits = spec.dataCodewords * 8;
  const termLen = Math.min(4, totalDataBits - bitBuffer.length);
  pushBits(0, termLen);
  while (bitBuffer.length % 8 !== 0) bitBuffer.push(0);

  const dataWords: number[] = [];
  for (let i = 0; i < bitBuffer.length; i += 8) {
    let w = 0;
    for (let b = 0; b < 8; b++) w = (w << 1) | bitBuffer[i + b];
    dataWords.push(w);
  }
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (dataWords.length < spec.dataCodewords) {
    dataWords.push(padBytes[padIdx % 2]);
    padIdx++;
  }

  // Split into RS blocks & interleave data + EC codewords
  const dataBlocks: number[][] = [];
  const ecBlocks: number[][] = [];
  let offset = 0;
  for (const blockLen of spec.blocks) {
    const slice = dataWords.slice(offset, offset + blockLen);
    offset += blockLen;
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeEc(slice, spec.ecPerBlock));
  }

  const out: number[] = [];
  const maxDataLen = Math.max(...spec.blocks);
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) out.push(blk[i]);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const ec of ecBlocks) {
      if (i < ec.length) out.push(ec[i]);
    }
  }
  return out;
}

function createEmptyGrid(size: number): { modules: boolean[][]; reserved: boolean[][] } {
  const modules = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const reserved = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  return { modules, reserved };
}

function placeFinder(modules: boolean[][], reserved: boolean[][], size: number, top: number, left: number) {
  for (let dr = -1; dr <= 7; dr++) {
    for (let dc = -1; dc <= 7; dc++) {
      const r = top + dr;
      const c = left + dc;
      if (r < 0 || r >= size || c < 0 || c >= size) continue;
      const inRing =
        dr >= 0 &&
        dr <= 6 &&
        dc >= 0 &&
        dc <= 6 &&
        (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
      modules[r][c] = inRing;
      reserved[r][c] = true;
    }
  }
}

function placeAlignment(modules: boolean[][], reserved: boolean[][], centerR: number, centerC: number) {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const r = centerR + dr;
      const c = centerC + dc;
      const dark = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
      modules[r][c] = dark;
      reserved[r][c] = true;
    }
  }
}

function setupFunctionPatterns(size: number, spec: VersionSpec) {
  const { modules, reserved } = createEmptyGrid(size);

  // Three finder patterns + 1-module separators
  placeFinder(modules, reserved, size, 0, 0);
  placeFinder(modules, reserved, size, 0, size - 7);
  placeFinder(modules, reserved, size, size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    const dark = i % 2 === 0;
    if (!reserved[6][i]) {
      modules[6][i] = dark;
      reserved[6][i] = true;
    }
    if (!reserved[i][6]) {
      modules[i][6] = dark;
      reserved[i][6] = true;
    }
  }

  // Alignment patterns
  const coords = spec.alignmentCoords;
  for (const r of coords) {
    for (const c of coords) {
      if (reserved[r][c]) continue;
      placeAlignment(modules, reserved, r, c);
    }
  }

  // Dark module & reserve format information strips
  modules[4 * spec.version + 9][8] = true;
  reserved[4 * spec.version + 9][8] = true;

  for (let i = 0; i < 9; i++) {
    if (!reserved[8][i]) reserved[8][i] = true;
    if (!reserved[i][8]) reserved[i][8] = true;
  }
  for (let i = 0; i < 8; i++) {
    reserved[8][size - 1 - i] = true;
    reserved[size - 1 - i][8] = true;
  }

  return { modules, reserved };
}

function placeDataBits(modules: boolean[][], reserved: boolean[][], codewords: number[], remainderBits: number) {
  const size = modules.length;
  const bits: number[] = [];
  for (const w of codewords) {
    for (let b = 7; b >= 0; b--) bits.push((w >>> b) & 1);
  }
  for (let i = 0; i < remainderBits; i++) bits.push(0);

  let bitIdx = 0;
  let upward = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--; // Skip vertical timing column
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step;
      for (const offset of [0, -1]) {
        const c = col + offset;
        if (!reserved[row][c]) {
          const bit = bitIdx < bits.length ? bits[bitIdx++] : 0;
          modules[row][c] = bit === 1;
        }
      }
    }
    upward = !upward;
  }
}

function maskCondition(maskId: number, r: number, c: number): boolean {
  switch (maskId) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function formatBitsBch(ecBits: number, maskId: number): number {
  const data = (ecBits << 3) | maskId;
  let rem = data << 10;
  const poly = 0b10100110111;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= poly << (i - 10);
  }
  return ((data << 10) | rem) ^ 0b101010000010010;
}

function applyFormatInfo(modules: boolean[][], maskId: number) {
  const size = modules.length;
  // EC Level L = 01
  const fmt = formatBitsBch(0b01, maskId);
  for (let i = 0; i < 15; i++) {
    const bit = ((fmt >>> i) & 1) === 1;
    // Vertical
    if (i < 6) modules[i][8] = bit;
    else if (i < 8) modules[i + 1][8] = bit;
    else modules[size - 15 + i][8] = bit;
    // Horizontal
    if (i < 8) modules[8][size - 1 - i] = bit;
    else if (i < 9) modules[8][7] = bit;
    else modules[8][14 - i] = bit;
  }
}

function evaluatePenalty(modules: boolean[][]): number {
  const size = modules.length;
  let penalty = 0;

  // Rule 1: 5+ consecutive same-color modules in rows/cols
  for (let r = 0; r < size; r++) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c++) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const b = modules[r][c];
      if (b === modules[r][c + 1] && b === modules[r + 1][c] && b === modules[r + 1][c + 1]) {
        penalty += 3;
      }
    }
  }

  // Rule 4: proportion of dark modules vs 50%
  let darkCount = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) darkCount++;
    }
  }
  const pct = (darkCount * 100) / (size * size);
  const k = Math.floor(Math.abs(pct - 50) / 5);
  penalty += k * 10;

  return penalty;
}

/**
 * Generate a boolean QR code matrix (`true` = dark module, `false` = light module).
 * Supports UTF-8 strings up to 134 bytes cleanly (EC Level L, Versions 1–6).
 */
export function generateQrMatrix(text: string): boolean[][] {
  const bytes = encodeUtf8Bytes(text);
  // 4-bit mode + 8-bit len = 12 bits overhead -> usable data bytes = dataCodewords - 2
  const spec = VERSION_SPECS_L.find((s) => bytes.length <= s.dataCodewords - 2);
  if (!spec) {
    throw new Error(`QR payload too long (${bytes.length} bytes, max ${VERSION_SPECS_L[VERSION_SPECS_L.length - 1].dataCodewords - 2})`);
  }

  const codewords = buildCodewords(bytes, spec);
  const base = setupFunctionPatterns(spec.size, spec);
  placeDataBits(base.modules, base.reserved, codewords, REMAINDER_BITS[spec.version]);

  let bestPenalty = Infinity;
  let bestModules: boolean[][] | null = null;

  for (let maskId = 0; maskId < 8; maskId++) {
    const candidate = base.modules.map((row) => [...row]);
    for (let r = 0; r < spec.size; r++) {
      for (let c = 0; c < spec.size; c++) {
        if (!base.reserved[r][c] && maskCondition(maskId, r, c)) {
          candidate[r][c] = !candidate[r][c];
        }
      }
    }
    applyFormatInfo(candidate, maskId);
    const p = evaluatePenalty(candidate);
    if (p < bestPenalty) {
      bestPenalty = p;
      bestModules = candidate;
    }
  }

  return bestModules!;
}
