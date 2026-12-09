import { describe, it, expect } from 'vitest';
import { generateQrMatrix } from './qr-code';

describe('generateQrMatrix', () => {
  it('produces a valid square QR matrix with finder and timing patterns for a LAN URL', () => {
    const matrix = generateQrMatrix('http://192.168.1.42:3000');
    const size = matrix.length;
    expect(size).toBe(25); // 25 bytes fits in Version 2 (25x25) at EC Level L
    for (const row of matrix) {
      expect(row.length).toBe(size);
    }

    // Top-left 7x7 finder outer border must be dark
    for (let i = 0; i < 7; i++) {
      expect(matrix[0][i]).toBe(true);
      expect(matrix[6][i]).toBe(true);
      expect(matrix[i][0]).toBe(true);
      expect(matrix[i][6]).toBe(true);
    }
    // Center 3x3 of top-left finder
    expect(matrix[3][3]).toBe(true);

    // Top-right & bottom-left finder corners
    expect(matrix[0][size - 1]).toBe(true);
    expect(matrix[size - 1][0]).toBe(true);

    // Dark module at (4*version + 9, 8) -> version 2 => row 17, col 8
    expect(matrix[4 * 2 + 9][8]).toBe(true);

    // Timing strip row 6 alternates dark/light starting at col 8
    for (let c = 8; c < size - 8; c++) {
      expect(matrix[6][c]).toBe(c % 2 === 0);
    }
  });

  it('scales cleanly to Version 1 for short strings and higher versions for longer URLs', () => {
    expect(generateQrMatrix('http://a.co').length).toBe(21);
    const longUrl = 'http://192.168.100.245:3000/en/series/autumn-light-2025';
    const bigMatrix = generateQrMatrix(longUrl);
    expect(bigMatrix.length).toBeGreaterThanOrEqual(29);
  });
});
