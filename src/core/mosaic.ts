/**
 * Mosaic stage. Operates EXCLUSIVELY on the already-synthesized surrogate
 * buffer; it never receives, reads or falls back to original image pixels.
 */

import type { MosaicStyle } from './types';
import { createCryptoRng, type CSPRNG } from './rng';

function clampInt(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}

/** Block-average pixelation over the surrogate. */
function applyPixelate(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  block: number,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y0 = 0; y0 < height; y0 += block) {
    const y1 = Math.min(height, y0 + block);
    for (let x0 = 0; x0 < width; x0 += block) {
      const x1 = Math.min(width, x0 + block);
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let count = 0;
      for (let y = y0; y < y1; y++) {
        let o = (y * width + x0) * 4;
        for (let x = x0; x < x1; x++, o += 4) {
          sr += src[o]!;
          sg += src[o + 1]!;
          sb += src[o + 2]!;
          count++;
        }
      }
      const r = Math.round(sr / count);
      const g = Math.round(sg / count);
      const b = Math.round(sb / count);
      for (let y = y0; y < y1; y++) {
        let o = (y * width + x0) * 4;
        for (let x = x0; x < x1; x++, o += 4) {
          out[o] = r;
          out[o + 1] = g;
          out[o + 2] = b;
          out[o + 3] = 255;
        }
      }
    }
  }
  return out;
}

function boxBlurHorizontal(
  src: Uint8ClampedArray,
  dst: Uint8ClampedArray,
  width: number,
  height: number,
  radius: number,
): void {
  const window = radius * 2 + 1;
  const lastX = width - 1;
  for (let y = 0; y < height; y++) {
    const rowBase = y * width * 4;
    let sr = 0;
    let sg = 0;
    let sb = 0;
    for (let k = -radius; k <= radius; k++) {
      const sx = (k < 0 ? 0 : k > lastX ? lastX : k) * 4 + rowBase;
      sr += src[sx]!;
      sg += src[sx + 1]!;
      sb += src[sx + 2]!;
    }
    for (let x = 0; x < width; x++) {
      const o = rowBase + x * 4;
      dst[o] = Math.round(sr / window);
      dst[o + 1] = Math.round(sg / window);
      dst[o + 2] = Math.round(sb / window);
      dst[o + 3] = 255;
      // Slide the clamped window one pixel to the right.
      const outX = x - radius;
      const inX = x + radius + 1;
      const ox = (outX < 0 ? 0 : outX > lastX ? lastX : outX) * 4 + rowBase;
      const ix = (inX < 0 ? 0 : inX > lastX ? lastX : inX) * 4 + rowBase;
      sr += src[ix]! - src[ox]!;
      sg += src[ix + 1]! - src[ox + 1]!;
      sb += src[ix + 2]! - src[ox + 2]!;
    }
  }
}

function boxBlurVertical(
  src: Uint8ClampedArray,
  dst: Uint8ClampedArray,
  width: number,
  height: number,
  radius: number,
): void {
  const window = radius * 2 + 1;
  const lastY = height - 1;
  const rowStride = width * 4;
  for (let x = 0; x < width; x++) {
    const colBase = x * 4;
    let sr = 0;
    let sg = 0;
    let sb = 0;
    for (let k = -radius; k <= radius; k++) {
      const sy =
        (k < 0 ? 0 : k > lastY ? lastY : k) * rowStride + colBase;
      sr += src[sy]!;
      sg += src[sy + 1]!;
      sb += src[sy + 2]!;
    }
    for (let y = 0; y < height; y++) {
      const o = y * rowStride + colBase;
      dst[o] = Math.round(sr / window);
      dst[o + 1] = Math.round(sg / window);
      dst[o + 2] = Math.round(sb / window);
      dst[o + 3] = 255;
      const outY = y - radius;
      const inY = y + radius + 1;
      const oy =
        (outY < 0 ? 0 : outY > lastY ? lastY : outY) * rowStride + colBase;
      const iy =
        (inY < 0 ? 0 : inY > lastY ? lastY : inY) * rowStride + colBase;
      sr += src[iy]! - src[oy]!;
      sg += src[iy + 1]! - src[oy + 1]!;
      sb += src[iy + 2]! - src[oy + 2]!;
    }
  }
}

/**
 * Three alternating separable box-blur passes (horizontal + vertical)
 * approximate a Gaussian. Edge samples are clamped to the surrogate's own
 * border, so data outside the buffer can never leak in.
 */
function applyBlur(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  block: number,
): Uint8ClampedArray {
  const colorBytes = width * height * 4;
  const a = new Uint8ClampedArray(colorBytes);
  a.set(src.subarray(0, colorBytes));
  const b = new Uint8ClampedArray(colorBytes);
  const radius = Math.max(1, Math.round(block / 2));
  for (let round = 0; round < 3; round++) {
    boxBlurHorizontal(a, b, width, height, radius);
    boxBlurVertical(b, a, width, height, radius);
  }
  return a;
}

/**
 * Geometric crystal mosaic. Each square block is split into two triangular
 * facets along a randomly oriented diagonal (deterministic triangular lattice
 * topology, CSPRNG-selected orientation). Every facet is filled with the mean
 * colour of the surrogate pixels it contains.
 */
function applyCrystal(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  block: number,
  rng: CSPRNG,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y0 = 0; y0 < height; y0 += block) {
    const ch = Math.min(block, height - y0);
    for (let x0 = 0; x0 < width; x0 += block) {
      const cw = Math.min(block, width - x0);
      const slash = rng.randomFloat() < 0.5;
      const sr = [0, 0];
      const sg = [0, 0];
      const sb = [0, 0];
      const cnt = [0, 0];

      // Pass 1: accumulate per-triangle colour sums from the surrogate.
      for (let ly = 0; ly < ch; ly++) {
        for (let lx = 0; lx < cw; lx++) {
          const tri = slash
            ? lx * ch + ly * cw < cw * ch
              ? 0
              : 1
            : lx * ch > ly * cw
              ? 0
              : 1;
          const o = ((y0 + ly) * width + (x0 + lx)) * 4;
          sr[tri] = sr[tri]! + src[o]!;
          sg[tri] = sg[tri]! + src[o + 1]!;
          sb[tri] = sb[tri]! + src[o + 2]!;
          cnt[tri] = cnt[tri]! + 1;
        }
      }

      const meanR = [
        cnt[0]! > 0 ? Math.round(sr[0]! / cnt[0]!) : 0,
        cnt[1]! > 0 ? Math.round(sr[1]! / cnt[1]!) : 0,
      ];
      const meanG = [
        cnt[0]! > 0 ? Math.round(sg[0]! / cnt[0]!) : 0,
        cnt[1]! > 0 ? Math.round(sg[1]! / cnt[1]!) : 0,
      ];
      const meanB = [
        cnt[0]! > 0 ? Math.round(sb[0]! / cnt[0]!) : 0,
        cnt[1]! > 0 ? Math.round(sb[1]! / cnt[1]!) : 0,
      ];

      // Pass 2: fill every pixel with its facet mean.
      for (let ly = 0; ly < ch; ly++) {
        for (let lx = 0; lx < cw; lx++) {
          const tri = slash
            ? lx * ch + ly * cw < cw * ch
              ? 0
              : 1
            : lx * ch > ly * cw
              ? 0
              : 1;
          const o = ((y0 + ly) * width + (x0 + lx)) * 4;
          out[o] = meanR[tri]!;
          out[o + 1] = meanG[tri]!;
          out[o + 2] = meanB[tri]!;
          out[o + 3] = 255;
        }
      }
    }
  }
  return out;
}

/**
 * Applies the selected mosaic style to a surrogate buffer.
 *
 * @param buffer Surrogate RGBA pixels only; the original image is never passed.
 * @returns A new RGBA buffer with alpha fixed at 255.
 */
export function applyMosaic(
  buffer: Uint8ClampedArray,
  width: number,
  height: number,
  style: MosaicStyle,
  blockSize: number,
  rng?: CSPRNG,
): Uint8ClampedArray {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 0 ||
    height < 0
  ) {
    throw new RangeError('applyMosaic: invalid dimensions.');
  }
  const colorBytes = width * height * 4;
  if (buffer.length < colorBytes) {
    throw new RangeError('applyMosaic: buffer is smaller than width * height * 4.');
  }
  if (width === 0 || height === 0) return new Uint8ClampedArray(0);

  const maxDim = Math.max(width, height);
  const requested = Number.isFinite(blockSize) ? Math.round(blockSize) : 16;
  const block = clampInt(requested, 1, Math.max(1, maxDim));
  // Work on a private copy so the caller's surrogate buffer is never mutated.
  const src = new Uint8ClampedArray(colorBytes);
  src.set(buffer.subarray(0, colorBytes));

  switch (style) {
    case 'pixelate':
      return applyPixelate(src, width, height, block);
    case 'blur':
      return applyBlur(src, width, height, block);
    case 'crystal':
      return applyCrystal(src, width, height, block, rng ?? createCryptoRng());
    default: {
      const exhaustive: never = style;
      throw new RangeError(`applyMosaic: unknown style ${String(exhaustive)}`);
    }
  }
}
