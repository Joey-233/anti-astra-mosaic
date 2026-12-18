/**
 * Spatial-info-free surrogate image synthesis.
 *
 * ARCHITECTURAL RED LINE: `generateSurrogate` receives ONLY the output
 * dimensions, a quantized/perturbed palette, a mode and a CSPRNG. It cannot
 * receive original pixels, a mask, coordinates, edge maps or any other
 * spatial feature. The only channel from the secret image into this module is
 * the global colour distribution.
 */

import type { PaletteColor, SurrogateMode } from './types';
import type { CSPRNG } from './rng';

export interface SurrogateParams {
  width: number;
  height: number;
  palette: PaletteColor[];
  mode: SurrogateMode;
  rng: CSPRNG;
}

interface PreparedColor {
  r: number;
  g: number;
  b: number;
  weight: number;
}

interface PreparedPalette {
  colors: PreparedColor[];
  /** Cumulative distribution, strictly increasing, ending at 1. */
  cdf: number[];
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

/**
 * Validates and normalizes the palette at the trust boundary. Throws for an
 * unusable empty palette rather than emitting NaN pixels.
 */
function preparePalette(palette: PaletteColor[]): PreparedPalette {
  const cleaned: PreparedColor[] = [];
  for (const entry of palette) {
    if (!entry || !Number.isFinite(entry.r) || !Number.isFinite(entry.g) || !Number.isFinite(entry.b)) {
      continue;
    }
    const weight =
      Number.isFinite(entry.weight) && entry.weight > 0 ? entry.weight : 0;
    cleaned.push({
      r: clampByte(entry.r),
      g: clampByte(entry.g),
      b: clampByte(entry.b),
      weight,
    });
  }
  if (cleaned.length === 0) {
    throw new RangeError('generateSurrogate: palette must contain at least one valid colour.');
  }
  let total = 0;
  for (const c of cleaned) total += c.weight;
  if (!(total > 0) || !Number.isFinite(total)) {
    for (const c of cleaned) c.weight = 1 / cleaned.length;
  } else {
    for (const c of cleaned) c.weight /= total;
  }
  const cdf: number[] = new Array(cleaned.length);
  let running = 0;
  for (let i = 0; i < cleaned.length; i++) {
    running += cleaned[i]!.weight;
    cdf[i] = running;
  }
  cdf[cdf.length - 1] = 1;
  return { colors: cleaned, cdf };
}

/** Finds the palette bin containing `t` in [0, 1). */
function findBin(t: number, cdf: number[]): number {
  const clamped = clamp(t, 0, 1 - 1e-12);
  for (let i = 0; i < cdf.length; i++) {
    if (clamped < cdf[i]!) return i;
  }
  return cdf.length - 1;
}

function writePixel(
  data: Uint8ClampedArray,
  offset: number,
  r: number,
  g: number,
  b: number,
): void {
  data[offset] = r;
  data[offset + 1] = g;
  data[offset + 2] = b;
  data[offset + 3] = 255;
}

function fillSolid(
  data: Uint8ClampedArray,
  color: PreparedColor,
): void {
  const r = clampByte(color.r);
  const g = clampByte(color.g);
  const b = clampByte(color.b);
  for (let o = 0; o < data.length; o += 4) {
    data[o] = r;
    data[o + 1] = g;
    data[o + 2] = b;
    data[o + 3] = 255;
  }
}

// ---------------------------------------------------------------------------
// 1. Organic: multi-scale value noise + domain warping + soft palette blend
// ---------------------------------------------------------------------------

interface NoiseGrid {
  cols: number;
  rows: number;
  values: Float32Array;
  stride: number;
}

function createNoiseGrid(
  cols: number,
  rows: number,
  rng: CSPRNG,
  centerRowsAndColumns = false,
): NoiseGrid {
  const c = Math.max(1, Math.floor(cols));
  const r = Math.max(1, Math.floor(rows));
  const stride = c + 1;
  const values = new Float32Array(stride * (r + 1));
  for (let i = 0; i < values.length; i++) {
    values[i] = rng.randomFloat();
  }
  if (centerRowsAndColumns) {
    // Double-centering gives every lattice row and column zero mean. After
    // bilinear sampling each octave therefore has (near) zero spatial mean on
    // every vertical/horizontal slice, which suppresses accidental global
    // correlation with low-frequency layouts such as half/half splits.
    for (let y = 0; y <= r; y++) {
      let mean = 0;
      for (let x = 0; x <= c; x++) mean += values[y * stride + x]!;
      mean /= stride;
      for (let x = 0; x <= c; x++) values[y * stride + x] = values[y * stride + x]! - mean;
    }
    for (let x = 0; x <= c; x++) {
      let mean = 0;
      for (let y = 0; y <= r; y++) mean += values[y * stride + x]!;
      mean /= r + 1;
      for (let y = 0; y <= r; y++) values[y * stride + x] = values[y * stride + x]! - mean;
    }
  }
  return { cols: c, rows: r, values, stride };
}

function smoothstep(t: number): number {
  return t * t * (3 - 2 * t);
}

/** Bilinear value-noise sample, u/v in [0, 1]. */
function sampleGrid(grid: NoiseGrid, u: number, v: number): number {
  const x = clamp(u, 0, 1) * grid.cols;
  const y = clamp(v, 0, 1) * grid.rows;
  const x0 = Math.min(grid.cols - 1, Math.floor(x));
  const y0 = Math.min(grid.rows - 1, Math.floor(y));
  const fx = smoothstep(x - x0);
  const fy = smoothstep(y - y0);
  const s = grid.stride;
  const v00 = grid.values[x0 + y0 * s]!;
  const v10 = grid.values[x0 + 1 + y0 * s]!;
  const v01 = grid.values[x0 + (y0 + 1) * s]!;
  const v11 = grid.values[x0 + 1 + (y0 + 1) * s]!;
  const top = v00 + (v10 - v00) * fx;
  const bottom = v01 + (v11 - v01) * fx;
  return top + (bottom - top) * fy;
}

function anisotropicCells(base: number, width: number, height: number): [number, number] {
  const maxDim = Math.max(width, height);
  const cols = Math.max(1, Math.round((base * width) / maxDim));
  const rows = Math.max(1, Math.round((base * height) / maxDim));
  return [cols, rows];
}

/**
 * Maps a continuous value t in [0,1] through the palette CDF. Only a narrow
 * transition band on each cluster boundary is blended, giving natural soft
 * edges while keeping most pixels at an actual palette cluster colour.
 */
function sampleSoftPalette(
  t: number,
  palette: PreparedPalette,
): [number, number, number] {
  const { colors, cdf } = palette;
  if (colors.length === 1) {
    const c = colors[0]!;
    return [c.r, c.g, c.b];
  }
  const clamped = clamp(t, 0, 1 - 1e-12);
  const bin = findBin(clamped, cdf);
  const low = bin === 0 ? 0 : cdf[bin - 1]!;
  const high = cdf[bin]!;
  const width = Math.max(1e-12, high - low);
  const local = clamp((clamped - low) / width, 0, 1);
  const edge = 0.08;
  const cur = colors[bin]!;
  if (bin > 0 && local < edge) {
    const prev = colors[bin - 1]!;
    const curFraction = 0.5 + 0.5 * (local / edge);
    return [
      prev.r + (cur.r - prev.r) * curFraction,
      prev.g + (cur.g - prev.g) * curFraction,
      prev.b + (cur.b - prev.b) * curFraction,
    ];
  }
  if (bin < colors.length - 1 && local > 1 - edge) {
    const next = colors[bin + 1]!;
    const nextFraction = 0.5 * ((local - (1 - edge)) / edge);
    return [
      cur.r + (next.r - cur.r) * nextFraction,
      cur.g + (next.g - cur.g) * nextFraction,
      cur.b + (next.b - cur.b) * nextFraction,
    ];
  }
  return [cur.r, cur.g, cur.b];
}

function synthesizeOrganic(
  width: number,
  height: number,
  palette: PreparedPalette,
  rng: CSPRNG,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  if (width === 0 || height === 0) return out;

  const octaveCount = 4;
  // A fairly high base frequency (16 cells across the long side) keeps the
  // field visually organic while avoiding huge low-frequency blobs; smaller
  // effective sample sizes would make random outputs correlate by chance
  // with low-frequency input layouts such as left/right splits.
  const baseCells = 16;
  const warpCols = Math.max(1, Math.round((4 * width) / Math.max(width, height)));
  const warpRows = Math.max(1, Math.round((4 * height) / Math.max(width, height)));
  const warpGridX = createNoiseGrid(warpCols, warpRows, rng);
  const warpGridY = createNoiseGrid(warpCols, warpRows, rng);

  const grids: NoiseGrid[] = [];
  const amplitudes: number[] = [];
  let amp = 1;
  let ampSum = 0;
  for (let o = 0; o < octaveCount; o++) {
    const longCells = baseCells * Math.pow(2, o);
    const [cols, rows] = anisotropicCells(longCells, width, height);
    grids.push(createNoiseGrid(cols, rows, rng, true));
    amplitudes.push(amp);
    ampSum += amp;
    amp *= 0.55;
  }

  const warpStrength = 0.2;
  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height;
    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width;
      const ox = (sampleGrid(warpGridX, u, v) - 0.5) * warpStrength;
      const oy = (sampleGrid(warpGridY, u, v) - 0.5) * warpStrength;
      const wu = clamp(u + ox, 0, 1);
      const wv = clamp(v + oy, 0, 1);
      let n = 0;
      for (let o = 0; o < octaveCount; o++) {
        n += amplitudes[o]! * sampleGrid(grids[o]!, wu, wv);
      }
      n /= ampSum;
      // Map the roughly Gaussian centred fBm through a logistic normal CDF
      // approximation. The resulting field is close to uniform on [0,1), so
      // each palette interval receives approximately its declared weight
      // (important for the anti-ink guard's percentage guarantees).
      const zScore = n / 0.16;
      const t = clamp(1 / (1 + Math.exp(-1.702 * zScore)), 0, 1 - 1e-9);
      const [r, g, b] = sampleSoftPalette(t, palette);
      writePixel(out, (y * width + x) * 4, r, g, b);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 2. Decoy text: procedural, non-semantic pseudo-glyph strokes
// ---------------------------------------------------------------------------

type GlyphKind = 'cjk' | 'latin' | 'digit' | 'punct';

interface GlyphCandidate {
  x: number;
  yOffset: number;
  width: number;
  height: number;
  mask: Uint8Array;
  inkCount: number;
}

function pickGlyphKind(rng: CSPRNG): GlyphKind {
  const t = rng.randomFloat();
  if (t < 0.42) return 'cjk';
  if (t < 0.66) return 'latin';
  if (t < 0.82) return 'digit';
  return 'punct';
}

/**
 * Rasterizes an abstract glyph on a logical cell grid. No font, Unicode text
 * or real character outlines are used: each glyph is a random combination of
 * horizontal / vertical / diagonal brush cells, boxes and dots.
 */
function rasterizeGlyph(
  kind: GlyphKind,
  gw: number,
  gh: number,
  rng: CSPRNG,
): Uint8Array {
  const cols = kind === 'cjk' ? 8 : kind === 'latin' ? 5 : kind === 'digit' ? 5 : 3;
  const rows = kind === 'cjk' ? 9 : kind === 'latin' ? 7 : kind === 'digit' ? 8 : 3;
  const mask = new Uint8Array(gw * gh);

  const setRect = (c0: number, c1: number, r0: number, r1: number): void => {
    let ca = clamp(Math.floor(c0), 0, cols - 1);
    let cb = clamp(Math.floor(c1), 0, cols - 1);
    if (cb < ca) [ca, cb] = [cb, ca];
    let ra = clamp(Math.floor(r0), 0, rows - 1);
    let rb = clamp(Math.floor(r1), 0, rows - 1);
    if (rb < ra) [ra, rb] = [rb, ra];
    const x0 = clamp(Math.floor((ca * gw) / cols), 0, gw - 1);
    const x1 = clamp(Math.ceil(((cb + 1) * gw) / cols), x0 + 1, gw);
    const y0 = clamp(Math.floor((ra * gh) / rows), 0, gh - 1);
    const y1 = clamp(Math.ceil(((rb + 1) * gh) / rows), y0 + 1, gh);
    for (let y = y0; y < y1; y++) {
      const base = y * gw;
      for (let x = x0; x < x1; x++) mask[base + x] = 1;
    }
  };

  const H = (r: number, c0: number, c1: number, t = 1): void =>
    setRect(c0, c1, r, r + t - 1);
  const V = (c: number, r0: number, r1: number, t = 1): void =>
    setRect(c, c + t - 1, r0, r1);
  const D = (
    c0: number,
    r0: number,
    c1: number,
    r1: number,
    t = 1,
  ): void => {
    const dist = Math.abs(c1 - c0) + Math.abs(r1 - r0);
    const steps = Math.max(4, dist * 2);
    for (let s = 0; s <= steps; s++) {
      const f = s / steps;
      const c = Math.round(c0 + (c1 - c0) * f);
      const r = Math.round(r0 + (r1 - r0) * f);
      setRect(c, c + t - 1, r, r + t - 1);
    }
  };

  if (kind === 'punct') {
    if (rng.randomFloat() < 0.55) {
      // Short dash / ellipsis-like mark.
      const r = rng.randomInt(0, 2);
      const c0 = rng.randomInt(0, 1);
      H(r, c0, Math.min(2, c0 + rng.randomInt(1, 2)), 1);
    } else {
      // Dot-like mark.
      const c = rng.randomInt(0, 2);
      const r = rng.randomInt(0, 2);
      setRect(c, c, r, r);
    }
    return mask;
  }

  const pool: Array<() => void> = [];
  let strokeCount = 4;

  if (kind === 'cjk') {
    strokeCount = rng.randomInt(4, 6);
    pool.push(
      () => H(1, rng.randomInt(0, 1), cols - 1 - rng.randomInt(0, 1)),
      () => H(rng.randomInt(3, 5), rng.randomInt(0, 2), cols - 1 - rng.randomInt(0, 2)),
      () => H(rows - 2, rng.randomInt(0, 1), cols - 1 - rng.randomInt(0, 1)),
      () => V(rng.randomInt(3, 4), rng.randomInt(0, 1), rows - 1 - rng.randomInt(0, 1)),
      () => V(rng.randomInt(0, 1), rng.randomInt(2, 4), rng.randomInt(5, 7)),
      () => V(cols - 2 + rng.randomInt(0, 1), rng.randomInt(2, 4), rng.randomInt(5, 7)),
      () => D(rng.randomInt(0, 2), rng.randomInt(0, 2), cols - 1 - rng.randomInt(1, 2), rows - 1 - rng.randomInt(1, 2)),
      () => D(cols - 1 - rng.randomInt(0, 2), rng.randomInt(0, 2), rng.randomInt(1, 2), rows - 1 - rng.randomInt(1, 2)),
      () => {
        const c0 = rng.randomInt(1, 2);
        const r0 = rng.randomInt(2, 4);
        const c1 = Math.min(cols - 2, c0 + rng.randomInt(2, 3));
        const r1 = Math.min(rows - 2, r0 + rng.randomInt(1, 2));
        H(r0, c0, c1, 1);
        V(c0, r0, r1, 1);
        V(c1, r0, r1, 1);
        if (rng.randomFloat() < 0.5) H(r1, c0, c1, 1);
      },
      () => {
        const r = rng.randomInt(1, rows - 4);
        const c = rng.randomInt(2, cols - 3);
        H(r, c, Math.min(cols - 1, c + rng.randomInt(1, 2)), 1);
        const r2 = rng.randomInt(rows - 4, rows - 2);
        const c2 = rng.randomInt(1, cols - 3);
        H(r2, c2, Math.min(cols - 1, c2 + rng.randomInt(0, 1)), 1);
      },
    );
  } else if (kind === 'latin') {
    strokeCount = rng.randomInt(3, 4);
    pool.push(
      () => V(rng.randomInt(1, 2), rng.randomInt(1, 2), rng.randomInt(5, 6)),
      () => V(rng.randomInt(3, 4), rng.randomInt(1, 2), rng.randomInt(5, 6)),
      () => H(rng.randomInt(3, 4), rng.randomInt(1, 2), cols - 2),
      () => H(rng.randomInt(1, 2), rng.randomInt(1, 2), cols - 2 - rng.randomInt(0, 1)),
      () => H(rng.randomInt(5, 6), rng.randomInt(1, 2), cols - 2 - rng.randomInt(0, 1)),
      () => D(rng.randomInt(1, 2), rng.randomInt(1, 2), cols - 2 - rng.randomInt(0, 1), rng.randomInt(4, 6)),
      () => D(cols - 2 - rng.randomInt(0, 1), rng.randomInt(1, 2), rng.randomInt(1, 2), rng.randomInt(4, 6)),
      () => {
        const c = rng.randomInt(1, cols - 2);
        const r = rng.randomInt(4, rows - 2);
        setRect(c, c + rng.randomInt(0, 1), r, r);
      },
    );
  } else {
    strokeCount = rng.randomInt(3, 4);
    pool.push(
      () => H(rng.randomInt(1, 2), 1, cols - 2, 1),
      () => H(rng.randomInt(3, 4), rng.randomInt(1, 2), cols - 2 - rng.randomInt(0, 1), 1),
      () => H(rng.randomInt(6, 7), 1, cols - 2, 1),
      () => V(rng.randomInt(1, 2), rng.randomInt(1, 2), rng.randomInt(6, 7), 1),
      () => V(rng.randomInt(3, 4), rng.randomInt(3, 4), rng.randomInt(6, 7), 1),
      () => D(rng.randomInt(1, 2), rng.randomInt(1, 2), cols - 2, rng.randomInt(3, 5), 1),
      () => D(cols - 2, rng.randomInt(3, 4), rng.randomInt(1, 2), rows - 2, 1),
    );
  }

  // Shuffle primitives with the CSPRNG so every stroke combination and order
  // is unpredictable, then rasterize the selected subset.
  rng.shuffle(pool);
  const take = Math.min(strokeCount, pool.length);
  for (let i = 0; i < take; i++) pool[i]!();
  return mask;
}

function makeGlyphCandidate(
  rng: CSPRNG,
  lineH: number,
  maxWidth: number,
): GlyphCandidate | null {
  if (maxWidth < 1 || lineH < 1) return null;
  const kind = pickGlyphKind(rng);
  let ratioMin: number;
  let ratioMax: number;
  let aspectMin: number;
  let aspectMax: number;
  if (kind === 'cjk') {
    ratioMin = 0.72;
    ratioMax = 0.88;
    aspectMin = 0.72;
    aspectMax = 0.92;
  } else if (kind === 'latin') {
    ratioMin = 0.54;
    ratioMax = 0.72;
    aspectMin = 0.44;
    aspectMax = 0.62;
  } else if (kind === 'digit') {
    ratioMin = 0.6;
    ratioMax = 0.78;
    aspectMin = 0.44;
    aspectMax = 0.6;
  } else {
    ratioMin = 0.16;
    ratioMax = 0.3;
    aspectMin = 0.7;
    aspectMax = 1.1;
  }
  const desiredH = Math.round(lineH * rng.randomRange(ratioMin, ratioMax));
  const gh = clamp(desiredH, 1, Math.max(1, lineH));
  const desiredW = Math.round(gh * rng.randomRange(aspectMin, aspectMax));
  const gw = Math.max(1, desiredW);
  if (gw > maxWidth) return null;
  const mask = rasterizeGlyph(kind, gw, gh, rng);
  let inkCount = 0;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] === 1) inkCount++;
  }
  if (inkCount <= 0) return null;
  const yOffset = lineH > gh ? rng.randomInt(0, lineH - gh) : 0;
  return { x: 0, yOffset, width: gw, height: gh, mask, inkCount };
}

interface TextRow {
  top: number;
  height: number;
  quota: number;
}

function layoutTextRows(
  width: number,
  height: number,
  fgWeight: number,
  targetFg: number,
  rng: CSPRNG,
): TextRow[] {
  const baseLineH = clamp(
    Math.round(height * rng.randomRange(0.06, 0.1)),
    3,
    96,
  );
  const desiredCoverage =
    fgWeight >= 0.96
      ? 1
      : clamp(fgWeight / 0.94 + 0.02, 0.82, 0.96);

  const build = (allowGaps: boolean): Array<{ top: number; height: number }> => {
    const gapRatio =
      allowGaps && desiredCoverage < 0.995
        ? (1 - desiredCoverage) / desiredCoverage
        : 0;
    const rows: Array<{ top: number; height: number }> = [];
    let y = 0;
    let guard = 0;
    while (y < height && guard++ < 100000) {
      let lh = Math.round(baseLineH * rng.randomRange(0.86, 1.14));
      lh = clamp(lh, 1, height - y);
      rows.push({ top: y, height: lh });
      y += lh;
      if (y >= height) break;
      if (gapRatio > 0) {
        const gap = Math.round(lh * gapRatio * rng.randomRange(0.65, 1.35));
        y = Math.min(height, y + Math.max(0, gap));
      }
    }
    return rows;
  };

  let rawRows = build(true);
  let totalH = rawRows.reduce((sum, r) => sum + r.height, 0);
  // Fallback: when the target ink area is large, remove inter-line gaps and
  // let the bands cover the entire region so capacity is never short.
  if (rawRows.length === 0 || totalH * width < targetFg) {
    rawRows = build(false);
    totalH = rawRows.reduce((sum, r) => sum + r.height, 0);
  }
  if (rawRows.length === 0) return [];
  totalH = Math.max(1, totalH);

  const caps = rawRows.map((r) => r.height * width);
  const quotas = rawRows.map((r) => Math.floor((targetFg * r.height) / totalH));
  const fracs = rawRows.map((r, i) => ({
    i,
    frac: (targetFg * r.height) / totalH - quotas[i]!,
  }));
  let remainder = targetFg - quotas.reduce((a, b) => a + b, 0);
  fracs.sort((a, b) => b.frac - a.frac || a.i - b.i);
  let safety = 0;
  while (remainder > 0 && safety++ < rawRows.length * 4) {
    let progressed = false;
    for (const f of fracs) {
      if (remainder <= 0) break;
      if (quotas[f.i]! < caps[f.i]!) {
        quotas[f.i] = quotas[f.i]! + 1;
        remainder--;
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  // Defensive fallback: if anything still remains, fill any spare capacity.
  if (remainder > 0) {
    for (let i = 0; i < rawRows.length && remainder > 0; i++) {
      const spare = caps[i]! - quotas[i]!;
      const add = Math.min(spare, remainder);
      quotas[i] = quotas[i]! + add;
      remainder -= add;
    }
  }

  return rawRows.map((r, i) => ({
    top: r.top,
    height: r.height,
    quota: Math.min(quotas[i]!, caps[i]!),
  }));
}

/**
 * Expands existing ink inside a row band by random frontier dilation until
 * exactly `target` pixels are inked. If the band has no ink yet (e.g. the
 * quota is smaller than any glyph), random seed pixels are grown instead.
 * Mask states: 0 = empty, 1 = ink, 2 = frontier-queued (still transparent).
 */
function expandInkToQuota(
  mask: Uint8Array,
  width: number,
  height: number,
  target: number,
  initial: number,
  rng: CSPRNG,
): number {
  const total = width * height;
  let current = initial;
  if (current >= target || total === 0) return Math.min(current, target);
  const safeTarget = Math.min(target, total);
  let frontier: number[] = [];

  const enqueueNeighbors = (idx: number): void => {
    const x = idx % width;
    const y = (idx / width) | 0;
    for (let dy = -1; dy <= 1; dy++) {
      const ny = y + dy;
      if (ny < 0 || ny >= height) continue;
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = x + dx;
        if (nx < 0 || nx >= width) continue;
        const n = ny * width + nx;
        if (mask[n] === 0) {
          mask[n] = 2;
          frontier.push(n);
        }
      }
    }
  };

  if (current === 0) {
    const seed = rng.randomInt(0, total - 1);
    mask[seed] = 1;
    current++;
    enqueueNeighbors(seed);
  } else {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        if (mask[idx] !== 0) continue;
        let touchesInk = false;
        for (let dy = -1; dy <= 1 && !touchesInk; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= height) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = x + dx;
            if (nx < 0 || nx >= width) continue;
            if (mask[ny * width + nx] === 1) {
              touchesInk = true;
              break;
            }
          }
        }
        if (touchesInk) {
          mask[idx] = 2;
          frontier.push(idx);
        }
      }
    }
  }

  let safety = 0;
  while (current < safeTarget && safety++ < total * 2 + 16) {
    if (frontier.length === 0) {
      let seed = -1;
      for (let attempt = 0; attempt < 24; attempt++) {
        const cand = rng.randomInt(0, total - 1);
        if (mask[cand] === 0) {
          seed = cand;
          break;
        }
      }
      if (seed < 0) {
        const zeros: number[] = [];
        for (let i = 0; i < total; i++) {
          if (mask[i] === 0) zeros.push(i);
        }
        if (zeros.length === 0) break;
        seed = zeros[rng.randomInt(0, zeros.length - 1)]!;
      }
      mask[seed] = 1;
      current++;
      enqueueNeighbors(seed);
      continue;
    }

    const need = safeTarget - current;
    if (frontier.length <= need) {
      const layer = frontier;
      frontier = [];
      for (const idx of layer) {
        if (mask[idx] === 2) {
          mask[idx] = 1;
          current++;
          enqueueNeighbors(idx);
        }
      }
    } else {
      // Partial Fisher-Yates: take exactly `need` random frontier pixels.
      for (let k = 0; k < need; k++) {
        const j = rng.randomInt(k, frontier.length - 1);
        const tmp = frontier[k]!;
        frontier[k] = frontier[j]!;
        frontier[j] = tmp;
        mask[frontier[k]!] = 1;
      }
      current += need;
      break;
    }
  }
  return current;
}

function synthesizeDecoyText(
  width: number,
  height: number,
  palette: PreparedPalette,
  rng: CSPRNG,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  if (width === 0 || height === 0) return out;
  const colors = palette.colors;

  // Dominant weight colour becomes the "paper"; everything else is "ink".
  let bgIndex = 0;
  for (let i = 1; i < colors.length; i++) {
    if (colors[i]!.weight > colors[bgIndex]!.weight) bgIndex = i;
  }
  const background = colors[bgIndex]!;
  fillSolid(out, background);
  const fgColors = colors.filter((_, i) => i !== bgIndex);
  const fgWeights = fgColors.map((c) => c.weight);
  const fgWeight = fgColors.reduce((sum, c) => sum + c.weight, 0);
  if (fgColors.length === 0 || !(fgWeight > 0)) return out;

  const area = width * height;
  const targetFg = clamp(Math.round(fgWeight * area), 0, area);
  if (targetFg <= 0) return out;

  const rows = layoutTextRows(width, height, fgWeight, targetFg, rng);

  for (const row of rows) {
    if (row.quota <= 0) continue;
    const lh = row.height;
    const rowMask = new Uint8Array(width * lh);
    const candidates: GlyphCandidate[] = [];

    const leftMargin =
      width > 20 ? rng.randomInt(1, Math.max(1, Math.floor(width * 0.045))) : 0;
    const rightMargin =
      width > 20 ? rng.randomInt(1, Math.max(1, Math.floor(width * 0.045))) : 0;
    let cursor = leftMargin;
    let guard = 0;
    while (cursor < width - rightMargin && guard++ < 4096) {
      const avail = width - rightMargin - Math.floor(cursor);
      if (avail < 1) break;
      const cand = makeGlyphCandidate(rng, lh, avail);
      if (!cand) break;
      const x = Math.floor(cursor);
      if (x + cand.width > width - rightMargin) break;
      cand.x = x;
      candidates.push(cand);
      cursor =
        x +
        cand.width +
        Math.max(1, Math.round(lh * rng.randomRange(0.04, 0.16)));
    }

    // Random candidate order keeps low ink budgets spread across the full
    // line instead of clustering on the left, and adds per-render variety.
    rng.shuffle(candidates);
    let ink = 0;
    for (const cand of candidates) {
      if (ink + cand.inkCount > row.quota) continue;
      for (let gy = 0; gy < cand.height; gy++) {
        const targetRow = cand.yOffset + gy;
        if (targetRow < 0 || targetRow >= lh) continue;
        const maskRow = gy * cand.width;
        const bandRow = targetRow * width + cand.x;
        for (let gx = 0; gx < cand.width; gx++) {
          if (cand.mask[maskRow + gx] === 1) {
            rowMask[bandRow + gx] = 1;
          }
        }
      }
      ink += cand.inkCount;
    }

    if (ink < row.quota) {
      ink = expandInkToQuota(rowMask, width, lh, row.quota, ink, rng);
    }

    // One "ink" colour per line, drawn from the foreground palette weights.
    const fgPick = rng.pickWeighted(fgWeights);
    const inkColor = fgColors[Math.max(0, fgPick)]!;
    for (let yy = 0; yy < lh; yy++) {
      const bandBase = yy * width;
      let outOffset = ((row.top + yy) * width) * 4;
      for (let x = 0; x < width; x++) {
        if (rowMask[bandBase + x] === 1) {
          out[outOffset] = inkColor.r;
          out[outOffset + 1] = inkColor.g;
          out[outOffset + 2] = inkColor.b;
          out[outOffset + 3] = 255;
        }
        outOffset += 4;
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 3. Voronoi: jittered random seed set, nearest-seed cells, weighted colours
// ---------------------------------------------------------------------------

function synthesizeVoronoi(
  width: number,
  height: number,
  palette: PreparedPalette,
  rng: CSPRNG,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  if (width === 0 || height === 0) return out;
  if (palette.colors.length === 1) {
    fillSolid(out, palette.colors[0]!);
    return out;
  }

  const area = width * height;
  const cell = clamp(
    Math.round(Math.sqrt(area) / 14),
    6,
    Math.max(6, Math.min(48, Math.ceil(Math.sqrt(area)))),
  );
  const cols = Math.max(1, Math.ceil(width / cell));
  const rows = Math.max(1, Math.ceil(height / cell));
  const seedCount = cols * rows;
  const seedX = new Float32Array(seedCount);
  const seedY = new Float32Array(seedCount);
  const seedR = new Uint8Array(seedCount);
  const seedG = new Uint8Array(seedCount);
  const seedB = new Uint8Array(seedCount);
  const weights = palette.colors.map((c) => c.weight);

  for (let gy = 0; gy < rows; gy++) {
    for (let gx = 0; gx < cols; gx++) {
      const idx = gy * cols + gx;
      // Seeds stay inside their grid cell with a random jitter.
      seedX[idx] = gx * cell + rng.randomRange(0.1, 0.9) * cell;
      seedY[idx] = gy * cell + rng.randomRange(0.1, 0.9) * cell;
      const pick = Math.max(0, rng.pickWeighted(weights));
      const c = palette.colors[pick]!;
      seedR[idx] = c.r;
      seedG[idx] = c.g;
      seedB[idx] = c.b;
    }
  }

  for (let y = 0; y < height; y++) {
    const py = y + 0.5;
    const cy = Math.min(rows - 1, Math.floor(y / cell));
    for (let x = 0; x < width; x++) {
      const px = x + 0.5;
      const cx = Math.min(cols - 1, Math.floor(x / cell));
      let best = -1;
      let bestDist = Number.POSITIVE_INFINITY;
      // A 5x5 cell neighbourhood is guaranteed to contain the nearest seed
      // because seeds are constrained to [0.1, 0.9] of their own cell.
      for (let oy = -2; oy <= 2; oy++) {
        const gy = cy + oy;
        if (gy < 0 || gy >= rows) continue;
        for (let ox = -2; ox <= 2; ox++) {
          const gx = cx + ox;
          if (gx < 0 || gx >= cols) continue;
          const idx = gy * cols + gx;
          const dx = seedX[idx]! - px;
          const dy = seedY[idx]! - py;
          const d = dx * dx + dy * dy;
          if (d < bestDist) {
            bestDist = d;
            best = idx;
          }
        }
      }
      if (best < 0) best = gyClamp(cy, rows) * cols + cx; // defensive
      const o = (y * width + x) * 4;
      out[o] = seedR[best]!;
      out[o + 1] = seedG[best]!;
      out[o + 2] = seedB[best]!;
      out[o + 3] = 255;
    }
  }
  return out;
}

function gyClamp(v: number, max: number): number {
  return v < 0 ? 0 : v >= max ? max - 1 : v;
}

// ---------------------------------------------------------------------------
// 4. Entropy: IID weighted palette sampling + local micro-clusters
// ---------------------------------------------------------------------------

function synthesizeEntropy(
  width: number,
  height: number,
  palette: PreparedPalette,
  rng: CSPRNG,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  if (width === 0 || height === 0) return out;
  const { colors, cdf } = palette;

  for (let i = 0, o = 0; i < width * height; i++, o += 4) {
    const pick = findBin(rng.randomFloat(), cdf);
    const c = colors[pick]!;
    out[o] = c.r;
    out[o + 1] = c.g;
    out[o + 2] = c.b;
    out[o + 3] = 255;
  }

  // Local random micro-cluster perturbation.
  const area = width * height;
  const clusterCount = Math.floor(area / 520);
  for (let k = 0; k < clusterCount; k++) {
    const cx = rng.randomInt(0, width - 1);
    const cy = rng.randomInt(0, height - 1);
    const radius = rng.randomInt(1, 3);
    const pick = findBin(rng.randomFloat(), cdf);
    const c = colors[pick]!;
    const y0 = Math.max(0, cy - radius);
    const y1 = Math.min(height - 1, cy + radius);
    const x0 = Math.max(0, cx - radius);
    const x1 = Math.min(width - 1, cx + radius);
    const r2 = radius * radius + radius * 0.5;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = x - cx;
        const dy = y - cy;
        if (dx * dx + dy * dy > r2) continue;
        const o = (y * width + x) * 4;
        out[o] = c.r;
        out[o + 1] = c.g;
        out[o + 2] = c.b;
        out[o + 3] = 255;
      }
    }
  }
  return out;
}

/**
 * Generates a synthetic replacement image from size + palette + CSPRNG only.
 * Output length is exactly `width * height * 4`; every alpha byte is 255.
 */
export function generateSurrogate(params: SurrogateParams): Uint8ClampedArray {
  const { width, height, palette, mode, rng } = params;
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 0 ||
    height < 0
  ) {
    throw new RangeError('generateSurrogate: width/height must be non-negative integers.');
  }
  const prepared = preparePalette(palette);
  switch (mode) {
    case 'organic':
      return synthesizeOrganic(width, height, prepared, rng);
    case 'decoy-text':
      return synthesizeDecoyText(width, height, prepared, rng);
    case 'voronoi':
      return synthesizeVoronoi(width, height, prepared, rng);
    case 'entropy':
      return synthesizeEntropy(width, height, prepared, rng);
    default: {
      const exhaustive: never = mode;
      throw new RangeError(`generateSurrogate: unknown mode ${String(exhaustive)}`);
    }
  }
}
