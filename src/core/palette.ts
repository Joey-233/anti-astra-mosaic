/**
 * Position-blind global palette extraction.
 *
 * SECURITY INVARIANT: this module reads only the global multiset of colours
 * under the mask. It never stores, compares or otherwise uses pixel
 * coordinates `(x, y)`. A 5-bit-per-channel colour histogram is used as an
 * exact-count aggregation, which is both fast for large photographs and
 * inherently free of spatial features.
 */

import type { PaletteColor } from './types';
import type { CSPRNG } from './rng';

/** Hard safety interval for the minority foreground mass after the ink guard. */
export const INK_GUARD_SAFE_MIN = 0.18;
export const INK_GUARD_SAFE_MAX = 0.42;
/**
 * Inner resampling window. Keeping the draw inside [0.24, 0.36] leaves
 * headroom for the subsequent privacy jitter (and for soft palette blending
 * in some surrogate modes) while staying strictly inside the [0.18, 0.42]
 * safety interval.
 */
export const INK_GUARD_TARGET_MIN = 0.24;
export const INK_GUARD_TARGET_MAX = 0.36;

const INK_FOREGROUND_MAX_WEIGHT = 0.35;
const INK_BACKGROUND_MIN_WEIGHT = 0.45;
const INK_LUMA_DIFF_THRESHOLD = 80;

const BIN_COUNT = 32 * 32 * 32; // 5 bits per RGB channel
const DEFAULT_WEIGHT_JITTER = 0.1;
const DEFAULT_COLOR_JITTER = 6;

export type QuantizationAlgorithm = 'kmeans' | 'median-cut';

export interface PaletteExtractionOptions {
  /** Enable the anti-ink-ratio guard (default: false at this low level). */
  antiInkRatioGuard?: boolean;
  /** Relative palette-weight jitter in [0, 0.3]. Default 0.1. */
  weightJitter?: number;
  /** RGB channel jitter magnitude in [0, 16]. Default 6. */
  colorJitter?: number;
  /** Quantizer: K-Means++ (default) or Median Cut. */
  algorithm?: QuantizationAlgorithm;
  /** Inner guard resampling window, clamped to [0.18, 0.42]. */
  inkTargetMin?: number;
  inkTargetMax?: number;
}

export interface PaletteExtractionResult {
  palette: PaletteColor[];
  inkGuardTriggered: boolean;
  /** Max |finalWeight - rawQuantizedWeight| across all palette entries. */
  maxWeightDelta: number;
}

interface HistEntry {
  r: number;
  g: number;
  b: number;
  count: number;
}

interface RawColor {
  r: number;
  g: number;
  b: number;
  weight: number;
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function luma(r: number, g: number, b: number): number {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

function normalizeWeights(weights: number[]): number[] {
  const safe = weights.map((w) =>
    Number.isFinite(w) && w > 0 ? w : Number.MIN_VALUE,
  );
  let total = 0;
  for (const w of safe) total += w;
  if (!(total > 0) || !Number.isFinite(total)) {
    return safe.map(() => 1 / Math.max(1, safe.length));
  }
  const out = safe.map((w) => w / total);
  // Put floating-point residual on the largest entry so the sum is as close
  // to 1.0 as IEEE-754 permits.
  let last = 0;
  for (let i = 1; i < out.length; i++) {
    if (out[i]! > out[last]!) last = i;
  }
  const residual = 1 - out.reduce((a, b) => a + b, 0);
  if (out.length > 0 && Number.isFinite(residual)) out[last] = out[last]! + residual;
  return out;
}

function buildHistogram(
  pixels: Uint8ClampedArray,
  mask: Uint8Array,
  width: number,
  height: number,
): { entries: HistEntry[]; total: number } {
  const pixelCount = width * height;
  const counts = new Float64Array(BIN_COUNT);
  const sumsR = new Float64Array(BIN_COUNT);
  const sumsG = new Float64Array(BIN_COUNT);
  const sumsB = new Float64Array(BIN_COUNT);
  let total = 0;

  for (let i = 0; i < pixelCount; i++) {
    if (mask[i] !== 1) continue;
    const o = i * 4;
    const r = pixels[o]!;
    const g = pixels[o + 1]!;
    const b = pixels[o + 2]!;
    // Global colour-only aggregation: no coordinates are recorded.
    const bin = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    counts[bin] = counts[bin]! + 1;
    sumsR[bin] = sumsR[bin]! + r;
    sumsG[bin] = sumsG[bin]! + g;
    sumsB[bin] = sumsB[bin]! + b;
    total++;
  }

  const entries: HistEntry[] = [];
  for (let bin = 0; bin < BIN_COUNT; bin++) {
    const count = counts[bin]!;
    if (count <= 0) continue;
    entries.push({
      r: sumsR[bin]! / count,
      g: sumsG[bin]! / count,
      b: sumsB[bin]! / count,
      count,
    });
  }
  return { entries, total };
}

function distanceSq(
  r: number,
  g: number,
  b: number,
  center: readonly [number, number, number],
): number {
  const dr = r - center[0];
  const dg = g - center[1];
  const db = b - center[2];
  // Perceptually weighted Euclidean distance in sRGB.
  return 0.299 * dr * dr + 0.587 * dg * dg + 0.114 * db * db;
}

function quantizeKMeans(
  entries: HistEntry[],
  total: number,
  k: number,
  rng: CSPRNG,
): RawColor[] {
  const n = entries.length;
  if (n === 0) return [];
  const centers: Array<[number, number, number]> = [];
  const counts = entries.map((e) => e.count);

  const first = rng.pickWeighted(counts);
  const firstEntry = entries[Math.max(0, first)]!;
  centers.push([firstEntry.r, firstEntry.g, firstEntry.b]);

  const minDist = new Float64Array(n);
  minDist.fill(Number.POSITIVE_INFINITY);
  const scores = new Array<number>(n).fill(0);
  const targetClusters = Math.min(k, n);

  while (centers.length < targetClusters) {
    const newest = centers[centers.length - 1]!;
    let scoreTotal = 0;
    for (let i = 0; i < n; i++) {
      const e = entries[i]!;
      const d = distanceSq(e.r, e.g, e.b, newest);
      if (d < minDist[i]!) minDist[i] = d;
      const score = minDist[i]! * e.count;
      scores[i] = score;
      scoreTotal += score;
    }
    if (!(scoreTotal > 0) || !Number.isFinite(scoreTotal)) break;
    const chosen = rng.pickWeighted(scores);
    if (chosen < 0) break;
    const ce = entries[chosen]!;
    centers.push([ce.r, ce.g, ce.b]);
  }

  const m = centers.length;
  const sumsR = new Float64Array(m);
  const sumsG = new Float64Array(m);
  const sumsB = new Float64Array(m);
  const weightSums = new Float64Array(m);
  const assignment = new Int32Array(n);

  for (let iter = 0; iter < 16; iter++) {
    sumsR.fill(0);
    sumsG.fill(0);
    sumsB.fill(0);
    weightSums.fill(0);

    for (let i = 0; i < n; i++) {
      const e = entries[i]!;
      let best = 0;
      let bestD = distanceSq(e.r, e.g, e.b, centers[0]!);
      for (let c = 1; c < m; c++) {
        const d = distanceSq(e.r, e.g, e.b, centers[c]!);
        if (d < bestD) {
          bestD = d;
          best = c;
        }
      }
      assignment[i] = best;
      sumsR[best] = sumsR[best]! + e.r * e.count;
      sumsG[best] = sumsG[best]! + e.g * e.count;
      sumsB[best] = sumsB[best]! + e.b * e.count;
      weightSums[best] = weightSums[best]! + e.count;
    }

    let movement = 0;
    for (let c = 0; c < m; c++) {
      const ws = weightSums[c]!;
      if (!(ws > 0)) continue; // keep old center for an empty cluster
      const nr = sumsR[c]! / ws;
      const ng = sumsG[c]! / ws;
      const nb = sumsB[c]! / ws;
      const old = centers[c]!;
      const dr = nr - old[0];
      const dg = ng - old[1];
      const db = nb - old[2];
      movement = Math.max(movement, dr * dr + dg * dg + db * db);
      centers[c] = [nr, ng, nb];
    }
    if (movement < 1e-4) break;
  }

  // Final assignment against the converged centers.
  sumsR.fill(0);
  sumsG.fill(0);
  sumsB.fill(0);
  weightSums.fill(0);
  for (let i = 0; i < n; i++) {
    const e = entries[i]!;
    let best = 0;
    let bestD = distanceSq(e.r, e.g, e.b, centers[0]!);
    for (let c = 1; c < m; c++) {
      const d = distanceSq(e.r, e.g, e.b, centers[c]!);
      if (d < bestD) {
        bestD = d;
        best = c;
      }
    }
    sumsR[best] = sumsR[best]! + e.r * e.count;
    sumsG[best] = sumsG[best]! + e.g * e.count;
    sumsB[best] = sumsB[best]! + e.b * e.count;
    weightSums[best] = weightSums[best]! + e.count;
  }

  const out: RawColor[] = [];
  for (let c = 0; c < m; c++) {
    const ws = weightSums[c]!;
    if (!(ws > 0)) continue;
    out.push({
      r: clampByte(sumsR[c]! / ws),
      g: clampByte(sumsG[c]! / ws),
      b: clampByte(sumsB[c]! / ws),
      weight: ws / total,
    });
  }
  return out;
}

function weightedMeanColor(
  entries: HistEntry[],
  indices: number[],
): RawColor | null {
  let count = 0;
  let r = 0;
  let g = 0;
  let b = 0;
  for (const idx of indices) {
    const e = entries[idx]!;
    count += e.count;
    r += e.r * e.count;
    g += e.g * e.count;
    b += e.b * e.count;
  }
  if (!(count > 0)) return null;
  return {
    r: clampByte(r / count),
    g: clampByte(g / count),
    b: clampByte(b / count),
    weight: count,
  };
}

/**
 * Median Cut over the same colour-only histogram. Boxes are split at the
 * weighted median along their widest RGB channel.
 */
function quantizeMedianCut(
  entries: HistEntry[],
  k: number,
): RawColor[] {
  const n = entries.length;
  if (n === 0) return [];
  const target = Math.min(k, n);
  let boxes: number[][] = [entries.map((_, i) => i)];

  while (boxes.length < target) {
    let bestBox = -1;
    let bestScore = -1;
    let bestChannel: 'r' | 'g' | 'b' = 'r';

    for (let bi = 0; bi < boxes.length; bi++) {
      const box = boxes[bi]!;
      if (box.length <= 1) continue;
      let minR = 255;
      let maxR = 0;
      let minG = 255;
      let maxG = 0;
      let minB = 255;
      let maxB = 0;
      let boxCount = 0;
      for (const idx of box) {
        const e = entries[idx]!;
        if (e.r < minR) minR = e.r;
        if (e.r > maxR) maxR = e.r;
        if (e.g < minG) minG = e.g;
        if (e.g > maxG) maxG = e.g;
        if (e.b < minB) minB = e.b;
        if (e.b > maxB) maxB = e.b;
        boxCount += e.count;
      }
      const rangeR = maxR - minR;
      const rangeG = maxG - minG;
      const rangeB = maxB - minB;
      let range = rangeR;
      let channel: 'r' | 'g' | 'b' = 'r';
      if (rangeG > range) {
        range = rangeG;
        channel = 'g';
      }
      if (rangeB > range) {
        range = rangeB;
        channel = 'b';
      }
      if (range <= 0) continue;
      // Favour wide boxes that also carry meaningful pixel mass.
      const score = range * Math.log2(boxCount + 1);
      if (score > bestScore) {
        bestScore = score;
        bestBox = bi;
        bestChannel = channel;
      }
    }

    if (bestBox < 0) break;
    const box = boxes[bestBox]!;
    const sorted = box.slice().sort((a, b) => {
      const ea = entries[a]!;
      const eb = entries[b]!;
      return ea[bestChannel] - eb[bestChannel] || a - b;
    });
    let boxCount = 0;
    for (const idx of sorted) boxCount += entries[idx]!.count;
    const half = boxCount / 2;
    let prefix = 0;
    let split = 1;
    let bestGap = Number.POSITIVE_INFINITY;
    for (let i = 0; i < sorted.length - 1; i++) {
      prefix += entries[sorted[i]!]!.count;
      const gap = Math.abs(prefix - half);
      if (gap < bestGap) {
        bestGap = gap;
        split = i + 1;
      }
    }
    const left = sorted.slice(0, split);
    const right = sorted.slice(split);
    if (left.length === 0 || right.length === 0) break;
    boxes.splice(bestBox, 1, left, right);
  }

  const out: RawColor[] = [];
  for (const box of boxes) {
    const mean = weightedMeanColor(entries, box);
    if (mean) out.push(mean);
  }
  return out;
}

function sortByWeightDesc(colors: RawColor[]): RawColor[] {
  return colors.slice().sort((a, b) => {
    if (b.weight !== a.weight) return b.weight - a.weight;
    if (b.r !== a.r) return b.r - a.r;
    if (b.g !== a.g) return b.g - a.g;
    return b.b - a.b;
  });
}

interface InkGuardDetection {
  triggered: boolean;
  backgroundColor: RawColor | null;
  foregroundIndices: number[];
}

function detectInkGuard(raw: RawColor[]): InkGuardDetection {
  if (raw.length < 2) {
    return { triggered: false, backgroundColor: null, foregroundIndices: [] };
  }
  let bgIndex = 0;
  for (let i = 1; i < raw.length; i++) {
    if (raw[i]!.weight > raw[bgIndex]!.weight) bgIndex = i;
  }
  const bg = raw[bgIndex]!;
  const bgLuma = luma(bg.r, bg.g, bg.b);
  const foregroundIndices: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (i === bgIndex) continue;
    const c = raw[i]!;
    if (
      c.weight < INK_FOREGROUND_MAX_WEIGHT &&
      Math.abs(luma(c.r, c.g, c.b) - bgLuma) > INK_LUMA_DIFF_THRESHOLD
    ) {
      foregroundIndices.push(i);
    }
  }
  return {
    triggered:
      bg.weight >= INK_BACKGROUND_MIN_WEIGHT && foregroundIndices.length > 0,
    backgroundColor: bg,
    foregroundIndices,
  };
}

/**
 * Extracts a k-colour global palette from masked pixels and applies the
 * privacy transforms in order:
 *
 *   1. colour-only quantization (K-Means++ or Median Cut);
 *   2. optional anti-ink-ratio guard resampling;
 *   3. palette-weight privacy jitter, then RGB channel jitter;
 *   4. a final safety clamp for the guard's minority foreground mass.
 *
 * The returned palette is always non-empty and its weights sum to 1.0, even
 * for empty masks, a single colour, tiny regions or pure noise.
 */
export function extractQuantizedPalette(
  pixels: Uint8ClampedArray,
  mask: Uint8Array,
  width: number,
  height: number,
  k: number,
  rng: CSPRNG,
  options: PaletteExtractionOptions = {},
): PaletteExtractionResult {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 0 ||
    height < 0
  ) {
    throw new RangeError('extractQuantizedPalette: invalid dimensions.');
  }
  const pixelCount = width * height;
  if (pixels.length < pixelCount * 4) {
    throw new RangeError('extractQuantizedPalette: pixel buffer is too small.');
  }
  if (mask.length < pixelCount) {
    throw new RangeError('extractQuantizedPalette: mask buffer is too small.');
  }

  const requestedK = Number.isFinite(k)
    ? Math.max(1, Math.min(256, Math.floor(k)))
    : 5;
  const { entries, total } = buildHistogram(pixels, mask, width, height);

  // Empty / fully transparent selection: still return a valid palette.
  if (total === 0 || entries.length === 0) {
    return {
      palette: [{ r: 128, g: 128, b: 128, weight: 1 }],
      inkGuardTriggered: false,
      maxWeightDelta: 0,
    };
  }

  const algorithm: QuantizationAlgorithm =
    options.algorithm === 'median-cut' ? 'median-cut' : 'kmeans';
  let raw: RawColor[];
  if (entries.length <= requestedK) {
    raw = entries.map((e) => ({
      r: clampByte(e.r),
      g: clampByte(e.g),
      b: clampByte(e.b),
      weight: e.count / total,
    }));
  } else if (algorithm === 'median-cut') {
    raw = quantizeMedianCut(entries, requestedK);
  } else {
    raw = quantizeKMeans(entries, total, requestedK, rng);
  }
  if (raw.length === 0) {
    return {
      palette: [{ r: 128, g: 128, b: 128, weight: 1 }],
      inkGuardTriggered: false,
      maxWeightDelta: 0,
    };
  }
  raw = sortByWeightDesc(raw);
  const rawWeights = raw.map((c) => c.weight);

  // ---- Step 2: anti-ink-ratio guard ----------------------------------------
  let weights = raw.map((c) => c.weight);
  let inkGuardTriggered = false;
  let fgIndices: number[] = [];
  if (options.antiInkRatioGuard) {
    const detection = detectInkGuard(raw);
    if (detection.triggered) {
      fgIndices = detection.foregroundIndices;
      const fgOld = fgIndices.reduce((sum, idx) => sum + weights[idx]!, 0);
      if (fgOld > 0 && fgOld < 1) {
        const drawMin = clamp(
          finiteOr(options.inkTargetMin, INK_GUARD_TARGET_MIN),
          INK_GUARD_SAFE_MIN,
          INK_GUARD_SAFE_MAX,
        );
        const drawMax = clamp(
          finiteOr(options.inkTargetMax, INK_GUARD_TARGET_MAX),
          INK_GUARD_SAFE_MIN,
          INK_GUARD_SAFE_MAX,
        );
        const lo = Math.min(drawMin, drawMax);
        const hi = Math.max(drawMin, drawMax);
        const guardFgTarget = rng.randomRange(lo, hi);
        const fgScale = guardFgTarget / fgOld;
        const restScale = (1 - guardFgTarget) / (1 - fgOld);
        weights = weights.map((w, idx) =>
          fgIndices.includes(idx) ? w * fgScale : w * restScale,
        );
        inkGuardTriggered = true;
      }
    }
  }

  // ---- Step 3a: palette-weight privacy jitter ------------------------------
  const weightJitter = clamp(
    finiteOr(options.weightJitter, DEFAULT_WEIGHT_JITTER),
    0,
    0.3,
  );
  if (weightJitter > 0) {
    weights = weights.map((w) => {
      const factor = 1 + rng.randomRange(-weightJitter, weightJitter);
      return Math.max(Number.MIN_VALUE, w * factor);
    });
  }
  weights = normalizeWeights(weights);

  // The guard is a security invariant, so keep its foreground mass inside the
  // safety interval even when the caller requested a large weight jitter.
  if (inkGuardTriggered && fgIndices.length > 0) {
    const fgNow = fgIndices.reduce((sum, idx) => sum + weights[idx]!, 0);
    if (fgNow > 0 && fgNow < 1) {
      const clampedFg = clamp(
        fgNow,
        INK_GUARD_SAFE_MIN,
        INK_GUARD_SAFE_MAX,
      );
      if (Math.abs(clampedFg - fgNow) > 1e-12) {
        const fgScale = clampedFg / fgNow;
        const restScale = (1 - clampedFg) / (1 - fgNow);
        weights = weights.map((w, idx) =>
          fgIndices.includes(idx) ? w * fgScale : w * restScale,
        );
        weights = normalizeWeights(weights);
      }
    }
  }

  // ---- Step 3b: per-channel RGB jitter -------------------------------------
  const colorJitter = clamp(
    Math.round(finiteOr(options.colorJitter, DEFAULT_COLOR_JITTER)),
    0,
    16,
  );
  const palette: PaletteColor[] = raw.map((c, i) => {
    if (colorJitter <= 0) {
      return { r: c.r, g: c.g, b: c.b, weight: weights[i]! };
    }
    return {
      r: clampByte(c.r + rng.randomInt(-colorJitter, colorJitter)),
      g: clampByte(c.g + rng.randomInt(-colorJitter, colorJitter)),
      b: clampByte(c.b + rng.randomInt(-colorJitter, colorJitter)),
      weight: weights[i]!,
    };
  });

  let maxWeightDelta = 0;
  for (let i = 0; i < palette.length; i++) {
    const delta = Math.abs(palette[i]!.weight - rawWeights[i]!);
    if (delta > maxWeightDelta) maxWeightDelta = delta;
  }

  return {
    palette,
    inkGuardTriggered,
    maxWeightDelta,
  };
}
