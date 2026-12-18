import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REDACT_CONFIG,
  applyMosaic,
  buildSelectionMask,
  createCryptoRng,
  extractQuantizedPalette,
  generateSurrogate,
  redactImage,
  type ImageDataLike,
  type RedactConfig,
  type SelectionRegion,
} from '../src/core/index';

function makeImage(
  width: number,
  height: number,
  paint: (x: number, y: number) => [number, number, number],
): ImageDataLike {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = paint(x, y);
      const o = (y * width + x) * 4;
      data[o] = r;
      data[o + 1] = g;
      data[o + 2] = b;
      data[o + 3] = 255;
    }
  }
  return { width, height, data };
}

function lumaAt(data: Uint8ClampedArray, index: number): number {
  const o = index * 4;
  return 0.299 * data[o]! + 0.587 * data[o + 1]! + 0.114 * data[o + 2]!;
}

function pearson(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let meanA = 0;
  let meanB = 0;
  for (let i = 0; i < n; i++) {
    meanA += a[i]!;
    meanB += b[i]!;
  }
  meanA /= n;
  meanB /= n;
  let cov = 0;
  let varA = 0;
  let varB = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i]! - meanA;
    const db = b[i]! - meanB;
    cov += da * db;
    varA += da * da;
    varB += db * db;
  }
  if (varA <= 1e-12 || varB <= 1e-12) return 0;
  return cov / Math.sqrt(varA * varB);
}

function pixelDiffRatio(a: Uint8ClampedArray, b: Uint8ClampedArray): number {
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) diff++;
  }
  return diff / Math.max(1, a.length);
}

// ---------------------------------------------------------------------------
// 1. Architectural zero-leakage + CSPRNG
// ---------------------------------------------------------------------------
describe('1. architectural zero-leakage and CSPRNG independence', () => {
  const palette = [
    { r: 12, g: 14, b: 20, weight: 0.55 },
    { r: 236, g: 230, b: 218, weight: 0.35 },
    { r: 30, g: 160, b: 170, weight: 0.1 },
  ];

  it('exposes a single-argument API that needs only dimensions + palette', () => {
    // Compile-time red line: source pixels are NOT part of the API.
    if (false) {
      generateSurrogate({
        width: 8,
        height: 8,
        palette,
        mode: 'entropy',
        rng: createCryptoRng(),
        // @ts-expect-error generateSurrogate must never accept original pixels
        sourcePixels: new Uint8ClampedArray(8 * 8 * 4),
      });
    }

    expect(generateSurrogate.length).toBe(1);
    const params = {
      width: 48,
      height: 32,
      palette,
      mode: 'organic' as const,
      rng: createCryptoRng(),
    };
    const out = generateSurrogate(params);
    expect(out).toBeInstanceOf(Uint8ClampedArray);
    expect(out.length).toBe(48 * 32 * 4);
    for (let o = 3; o < out.length; o += 4) {
      expect(out[o]).toBe(255);
    }
  });

  it('generates different surrogate pixels from the same palette on consecutive runs', () => {
    for (const mode of ['organic', 'decoy-text', 'voronoi', 'entropy'] as const) {
      const a = generateSurrogate({
        width: 64,
        height: 48,
        palette,
        mode,
        rng: createCryptoRng(),
      });
      const b = generateSurrogate({
        width: 64,
        height: 48,
        palette,
        mode,
        rng: createCryptoRng(),
      });
      expect(a.length).toBe(64 * 48 * 4);
      expect(b.length).toBe(64 * 48 * 4);
      expect(pixelDiffRatio(a, b)).toBeGreaterThan(0.1);
    }
  });

  it('uses WebCrypto-backed bounded primitives without deterministic seeding', () => {
    const rng = createCryptoRng();
    for (let i = 0; i < 200; i++) {
      const f = rng.randomFloat();
      expect(f).toBeGreaterThanOrEqual(0);
      expect(f).toBeLessThan(1);
      const n = rng.randomInt(-3, 5);
      expect(Number.isInteger(n)).toBe(true);
      expect(n).toBeGreaterThanOrEqual(-3);
      expect(n).toBeLessThanOrEqual(5);
    }
    expect(rng.pickWeighted([0, 0, 1, 0])).toBe(2);
    expect(rng.pickWeighted([1, 0, 0])).toBe(0);
    const arr = [1, 2, 3, 4, 5];
    expect(rng.shuffle(arr).sort()).toEqual([1, 2, 3, 4, 5]);
  });
});

// ---------------------------------------------------------------------------
// 2. Two secrets with the same palette must be statistically indistinguishable
// ---------------------------------------------------------------------------
describe('2. same-palette, different-structure secrets are indistinguishable', () => {
  it('produces redactions whose spatial structure is uncorrelated with either secret', () => {
    const W = 160;
    const H = 160;
    // Both images are exactly 50% pure black / 50% pure white.
    const secretA = makeImage(W, H, (x) =>
      x < W / 2 ? [0, 0, 0] : [255, 255, 255],
    );
    const secretB = makeImage(W, H, (x, y) =>
      ((x >> 3) + (y >> 3)) % 2 === 0 ? [0, 0, 0] : [255, 255, 255],
    );

    const config: RedactConfig = {
      ...DEFAULT_REDACT_CONFIG,
      surrogateMode: 'entropy',
      mosaicStyle: 'pixelate',
      blockSize: 6,
      paletteSize: 3,
      weightJitter: 0.1,
      colorJitter: 6,
      safetyExpand: 0,
      antiInkRatioGuard: true,
    };
    const region: SelectionRegion = {
      id: 'full',
      kind: 'rect',
      x: 0,
      y: 0,
      width: W,
      height: H,
    };
    const outA = redactImage(secretA, [region], config);
    const outB = redactImage(secretB, [region], config);

    const gray = (img: ImageDataLike): number[] => {
      const result: number[] = [];
      for (let i = 0; i < W * H; i++) result.push(lumaAt(img.data, i));
      return result;
    };
    const origA = gray(secretA);
    const origB = gray(secretB);
    const finalA = gray(outA.final);
    const finalB = gray(outB.final);
    const decoyA = gray(outA.decoyOnly);
    const decoyB = gray(outB.decoyOnly);

    // Each secret's palette statistics are essentially identical, so the
    // output is generated from palette only and cannot track either layout.
    const rFinalA = pearson(finalA, origA);
    const rFinalB = pearson(finalB, origB);
    const rDecoyA = pearson(decoyA, origA);
    const rDecoyB = pearson(decoyB, origB);
    const origStructure = origA.map((v, i) => v - origB[i]!);
    const finalStructure = finalA.map((v, i) => v - finalB[i]!);
    const rStructure = pearson(finalStructure, origStructure);

    for (const r of [rFinalA, rFinalB, rDecoyA, rDecoyB, rStructure]) {
      expect(Math.abs(r)).toBeLessThan(0.15);
    }

    // Sanity: originals were not mutated, and two runs are fresh.
    expect(lumaAt(secretA.data, 0)).toBe(0);
    expect(pixelDiffRatio(outA.final.data, secretA.data)).toBeGreaterThan(0.4);
    expect(pixelDiffRatio(outA.final.data, outB.final.data)).toBeGreaterThan(0.4);
    expect(outA.audits[0]!.originalPixelsDestroyedPct).toBe(100);
    expect(outA.audits[0]!.architectureZeroSpatialInput).toBe(true);
    expect(outA.audits[0]!.csprngUsed).toBe(true);
    expect(outA.summary.coveredPixels).toBe(W * H);
  });
});

// ---------------------------------------------------------------------------
// 3. Hard overwrite, safety expansion and zero residual ghosting
// ---------------------------------------------------------------------------
describe('3. hard overwrite with zero alpha / edge residue', () => {
  it('overwrites the expanded mask 100% and leaves every outside pixel untouched', () => {
    const W = 256;
    const H = 256;
    const rect = { x: 64, y: 64, width: 128, height: 96 };
    const expand = 4;
    const mask = buildSelectionMask(
      W,
      H,
      { id: 'marker', kind: 'rect', ...rect },
      expand,
    );
    // 64-4=60 .. ceil(64+128)+4=196  => 136 px wide; 60..164 => 104 px high.
    expect(mask.x).toBe(60);
    expect(mask.y).toBe(60);
    expect(mask.width).toBe(136);
    expect(mask.height).toBe(104);
    expect(mask.coveredPixels).toBe(136 * 104);

    const markerMask = new Uint8Array(W * H);
    for (let y = mask.y; y < mask.y + mask.height; y++) {
      for (let x = mask.x; x < mask.x + mask.width; x++) {
        markerMask[y * W + x] = 1;
      }
    }
    const source = makeImage(W, H, (x, y) => {
      // High-intensity pure red / pure green checkerboard across the whole
      // selection + safety expansion zone.
      if (markerMask[y * W + x] === 1) {
        return ((x >> 2) + (y >> 2)) % 2 === 0 ? [255, 0, 0] : [0, 255, 0];
      }
      return [210, 210, 210];
    });

    const config: RedactConfig = {
      ...DEFAULT_REDACT_CONFIG,
      surrogateMode: 'entropy',
      mosaicStyle: 'pixelate',
      blockSize: 6,
      paletteSize: 4,
      weightJitter: 0.1,
      colorJitter: 6,
      safetyExpand: expand,
      antiInkRatioGuard: true,
    };
    const result = redactImage(
      source,
      [{ id: 'marker', kind: 'rect', ...rect }],
      config,
    );

    const final = result.final.data;
    const decoy = result.decoyOnly.data;
    let checked = 0;
    let exactResidual = 0;
    let lowChromaInsideFinal = 0;
    let lowChromaInsideDecoy = 0;
    const originalRed: number[] = [];
    const finalRed: number[] = [];
    const decoyRed: number[] = [];
    let outsideMismatch = 0;

    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const idx = y * W + x;
        const o = idx * 4;
        if (markerMask[idx] === 0) {
          // Outside the mask: every channel must be byte-identical.
          for (let c = 0; c < 4; c++) {
            if (
              final[o + c] !== source.data[o + c] ||
              decoy[o + c] !== source.data[o + c]
            ) {
              outsideMismatch++;
            }
          }
          continue;
        }
        checked++;
        if (final[o + 3] !== 255 || decoy[o + 3] !== 255) outsideMismatch++;
        const fr = final[o]!;
        const fg = final[o + 1]!;
        const fb = final[o + 2]!;
        const dr = decoy[o]!;
        const dg = decoy[o + 1]!;
        const db = decoy[o + 2]!;
        // No gray background bleed / alpha feathering from outside the mask.
        if (Math.max(fr, fg, fb) - Math.min(fr, fg, fb) < 50) lowChromaInsideFinal++;
        if (Math.max(dr, dg, db) - Math.min(dr, dg, db) < 50) lowChromaInsideDecoy++;
        if (
          fr === source.data[o] &&
          fg === source.data[o + 1] &&
          fb === source.data[o + 2]
        ) {
          exactResidual++;
        }
        originalRed.push(source.data[o]! > source.data[o + 1]! ? 1 : 0);
        finalRed.push(fr > fg ? 1 : 0);
        decoyRed.push(dr > dg ? 1 : 0);
      }
    }

    expect(outsideMismatch).toBe(0);
    expect(checked).toBe(mask.coveredPixels);
    expect(result.audits[0]!.coveredPixels).toBe(mask.coveredPixels);
    expect(result.summary.coveredPixels).toBe(mask.coveredPixels);
    // Palette entry colours are never gray [210,210,210]; alpha blending or
    // edge sampling from the unredacted surroundings would introduce it.
    expect(lowChromaInsideFinal).toBe(0);
    expect(lowChromaInsideDecoy).toBe(0);
    // Coincidental exact colour matches are possible because the palette is
    // derived from the marker itself, but there must be no positional residue.
    expect(exactResidual).toBeLessThan(mask.coveredPixels);
    expect(Math.abs(pearson(finalRed, originalRed))).toBeLessThan(0.15);
    expect(Math.abs(pearson(decoyRed, originalRed))).toBeLessThan(0.15);
  });
});

// ---------------------------------------------------------------------------
// 4. Anti-ink-ratio guard
// ---------------------------------------------------------------------------
describe('4. anti-ink-ratio guard on a sparse white-paper / black-ink image', () => {
  function makeSparseTextImage(W = 220, H = 160): ImageDataLike {
    return makeImage(W, H, (x, y) => {
      // Four lines of tiny procedural glyph-like strokes (~5% black pixels).
      for (let line = 0; line < 4; line++) {
        const gy = y - (20 + line * 32);
        if (gy < 0 || gy >= 12) continue;
        for (let g = 0; g < 12; g++) {
          const gx = x - (16 + g * 16);
          if (gx < 0 || gx >= 12) continue;
          // Horizontal bar + vertical stem for every glyph.
          if ((gy === 1 || gy === 2) && gx >= 1 && gx <= 9) return [0, 0, 0];
          if ((gx === 1 || gx === 2) && gy >= 3 && gy <= 8) return [0, 0, 0];
          // Extra diagonal / dot strokes for some glyphs.
          if (g % 2 === 0 && gy >= 4 && gy <= 8) {
            const d = Math.abs(gx - (3 + (gy - 4)));
            if (d <= 0) return [0, 0, 0];
          }
          if (g % 3 === 0 && gy >= 6 && gy <= 7 && gx >= 6 && gx <= 9) {
            return [0, 0, 0];
          }
        }
      }
      return [255, 255, 255];
    });
  }

  function darkRatio(data: Uint8ClampedArray): number {
    let dark = 0;
    const pixels = data.length / 4;
    for (let i = 0; i < pixels; i++) {
      if (lumaAt(data, i) < 128) dark++;
    }
    return dark / pixels;
  }

  it('resamples the minority ink mass into the safe interval', () => {
    const image = makeSparseTextImage();
    const originalDark = darkRatio(image.data);
    expect(originalDark).toBeGreaterThan(0.03);
    expect(originalDark).toBeLessThan(0.08);

    const region: SelectionRegion = {
      id: 'paper',
      kind: 'rect',
      x: 0,
      y: 0,
      width: image.width,
      height: image.height,
    };
    const guardOn: RedactConfig = {
      ...DEFAULT_REDACT_CONFIG,
      surrogateMode: 'decoy-text',
      mosaicStyle: 'pixelate',
      blockSize: 12,
      paletteSize: 4,
      weightJitter: 0.1,
      colorJitter: 6,
      safetyExpand: 0,
      antiInkRatioGuard: true,
    };
    const result = redactImage(image, [region], guardOn);
    const audit = result.audits[0]!;
    expect(audit.inkGuardTriggered).toBe(true);
    expect(audit.coveredPixels).toBe(image.width * image.height);

    // The X-Ray layer reveals the pre-mosaic decoy; dark ink must now occupy
    // a deliberately uninformative mass, far above the original ~5%.
    const decoyDark = darkRatio(result.decoyOnly.data);
    expect(decoyDark).toBeGreaterThan(0.15);
    expect(decoyDark).toBeLessThan(0.45);
    expect(decoyDark).toBeGreaterThan(originalDark * 3);

    // Verify the palette weights themselves carry the guarded mass.
    const palette = result.regions[0]!.palette;
    expect(palette.length).toBeGreaterThanOrEqual(2);
    const weightSum = palette.reduce((sum, c) => sum + c.weight, 0);
    expect(weightSum).toBeCloseTo(1, 8);
    const background = palette.reduce((a, b) => (b.weight > a.weight ? b : a));
    const foregroundWeight = 1 - background.weight;
    expect(foregroundWeight).toBeGreaterThanOrEqual(0.18 - 1e-6);
    expect(foregroundWeight).toBeLessThanOrEqual(0.42 + 1e-6);
    expect(audit.weightJitterApplied).toBeGreaterThan(0);

    // With the guard disabled the decoy preserves the sparse ~5% ink share.
    const guardOff: RedactConfig = { ...guardOn, antiInkRatioGuard: false };
    const unguarded = redactImage(image, [region], guardOff);
    expect(unguarded.audits[0]!.inkGuardTriggered).toBe(false);
    const unguardedDark = darkRatio(unguarded.decoyOnly.data);
    expect(unguardedDark).toBeGreaterThan(0.03);
    expect(unguardedDark).toBeLessThan(0.09);
  });
});

// ---------------------------------------------------------------------------
// 5. Full combination matrix + edge clipping + invariants + performance
// ---------------------------------------------------------------------------
describe('5. full mode/style/selection matrix and robustness', () => {
  const modes = ['organic', 'decoy-text', 'voronoi', 'entropy'] as const;
  const styles = ['pixelate', 'blur', 'crystal'] as const;
  const kinds = ['rect', 'brush'] as const;

  it('handles all combinations, including out-of-bounds edge selections, without NaN or alpha drift', () => {
    const W = 96;
    const H = 72;
    const image = makeImage(W, H, (x, y) => [
      (x * 3 + 20) % 256,
      (y * 5 + 40) % 256,
      ((x + y) * 7) % 256,
    ]);
    const started = Date.now();
    let cases = 0;

    for (const mode of modes) {
      for (const style of styles) {
        for (const kind of kinds) {
          const region: SelectionRegion =
            kind === 'rect'
              ? {
                  id: `${mode}-${style}-rect`,
                  kind: 'rect',
                  x: 60,
                  y: 40,
                  width: 60, // extends past the right and bottom edges
                  height: 50,
                }
              : {
                  id: `${mode}-${style}-brush`,
                  kind: 'brush',
                  points: [
                    { x: 62, y: 44 },
                    { x: 84, y: 60 },
                    { x: 104, y: 82 }, // partly outside the canvas
                  ],
                  radius: 8,
                };
          const config: RedactConfig = {
            ...DEFAULT_REDACT_CONFIG,
            surrogateMode: mode,
            mosaicStyle: style,
            blockSize: 10,
            paletteSize: 5,
            weightJitter: 0.15,
            colorJitter: 6,
            safetyExpand: 4,
            antiInkRatioGuard: true,
          };
          const mask = buildSelectionMask(W, H, region, config.safetyExpand);
          expect(mask.coveredPixels).toBeGreaterThan(0);
          expect(mask.x).toBeGreaterThanOrEqual(0);
          expect(mask.y).toBeGreaterThanOrEqual(0);
          expect(mask.x + mask.width).toBeLessThanOrEqual(W);
          expect(mask.y + mask.height).toBeLessThanOrEqual(H);
          expect(mask.mask.length).toBe(mask.width * mask.height);
          expect(mask.mask.reduce((a, b) => a + b, 0)).toBe(mask.coveredPixels);

          const result = redactImage(image, [region], config);
          cases++;
          expect(result.final.width).toBe(W);
          expect(result.final.height).toBe(H);
          expect(result.decoyOnly.width).toBe(W);
          expect(result.decoyOnly.height).toBe(H);
          expect(result.final.data.length).toBe(W * H * 4);
          expect(result.decoyOnly.data.length).toBe(W * H * 4);
          expect(result.audits).toHaveLength(1);
          expect(result.regions).toHaveLength(1);
          expect(result.audits[0]!.coveredPixels).toBe(mask.coveredPixels);
          expect(result.summary.coveredPixels).toBe(mask.coveredPixels);
          expect(result.summary.regionCount).toBe(1);
          expect(result.summary.originalPixelsDestroyedPct).toBe(100);
          expect(result.summary.architectureZeroSpatialInput).toBe(true);
          expect(result.summary.csprngUsed).toBe(true);

          const palette = result.regions[0]!.palette;
          expect(palette.length).toBeGreaterThanOrEqual(1);
          expect(palette.length).toBeLessThanOrEqual(config.paletteSize);
          for (const c of palette) {
            const valid =
              Number.isFinite(c.r) &&
              Number.isFinite(c.g) &&
              Number.isFinite(c.b) &&
              Number.isFinite(c.weight) &&
              c.r >= 0 &&
              c.r <= 255 &&
              c.g >= 0 &&
              c.g <= 255 &&
              c.b >= 0 &&
              c.b <= 255 &&
              c.weight > 0;
            if (!valid) throw new Error(`invalid palette colour: ${JSON.stringify(c)}`);
          }
          expect(palette.reduce((s, c) => s + c.weight, 0)).toBeCloseTo(1, 8);
          expect(Number.isFinite(result.audits[0]!.weightJitterApplied)).toBe(
            true,
          );

          let alphaMismatch = 0;
          for (let o = 3; o < result.final.data.length; o += 4) {
            if (result.final.data[o] !== 255 || result.decoyOnly.data[o] !== 255) {
              alphaMismatch++;
            }
          }
          expect(alphaMismatch).toBe(0);
          // Outside pixels must remain exactly equal to the source.
          let outsideDiff = 0;
          for (let idx = 0; idx < W * H; idx++) {
            const lx = idx % W - mask.x;
            const ly = Math.floor(idx / W) - mask.y;
            const inside =
              lx >= 0 &&
              ly >= 0 &&
              lx < mask.width &&
              ly < mask.height &&
              mask.mask[ly * mask.width + lx] === 1;
            if (inside) continue;
            const o = idx * 4;
            for (let c = 0; c < 4; c++) {
              if (
                result.final.data[o + c] !== image.data[o + c] ||
                result.decoyOnly.data[o + c] !== image.data[o + c]
              ) {
                outsideDiff++;
              }
            }
          }
          expect(outsideDiff).toBe(0);
        }
      }
    }

    expect(cases).toBe(24);
    // Generous wall-clock ceiling: guards against accidental quadratic blowups
    // without making the suite flaky on slow CI runners.
    expect(Date.now() - started).toBeLessThan(10000);
  });

  it('handles tiny, degenerate and empty selections with a valid palette contract', () => {
    const rng = createCryptoRng();
    const pixels = new Uint8ClampedArray(4 * 4);
    const mask = new Uint8Array(4);
    const fallback = extractQuantizedPalette(pixels, mask, 2, 2, 5, rng, {
      antiInkRatioGuard: true,
      weightJitter: 0.1,
      colorJitter: 6,
    });
    expect(fallback.palette.length).toBeGreaterThan(0);
    expect(fallback.palette.reduce((s, c) => s + c.weight, 0)).toBeCloseTo(1, 8);

    const solid = makeImage(8, 8, () => [17, 34, 51]);
    const solidMask = new Uint8Array(64).fill(1);
    const quantized = extractQuantizedPalette(
      solid.data,
      solidMask,
      8,
      8,
      6,
      rng,
      { antiInkRatioGuard: true, weightJitter: 0.1, colorJitter: 6 },
    );
    expect(quantized.palette.length).toBe(1);
    expect(quantized.inkGuardTriggered).toBe(false);
    expect(quantized.palette[0]!.weight).toBeCloseTo(1, 10);

    const emptyRegion: SelectionRegion = {
      id: 'empty',
      kind: 'rect',
      x: 500,
      y: 500,
      width: 20,
      height: 20,
    };
    const emptyResult = redactImage(solid, [emptyRegion], DEFAULT_REDACT_CONFIG);
    expect(emptyResult.audits[0]!.coveredPixels).toBe(0);
    expect(emptyResult.summary.coveredPixels).toBe(0);
    expect(emptyResult.final.data).toEqual(solid.data);

    // Median Cut and tiny image dimensions are supported without NaN.
    const colorful = makeImage(16, 16, (x, y) => [x * 16, y * 16, (x ^ y) * 15]);
    const colorfulMask = new Uint8Array(16 * 16).fill(1);
    const medianCut = extractQuantizedPalette(
      colorful.data,
      colorfulMask,
      16,
      16,
      4,
      rng,
      { algorithm: 'median-cut', weightJitter: 0.1, colorJitter: 6 },
    );
    expect(medianCut.palette.length).toBeGreaterThanOrEqual(2);
    expect(medianCut.palette.length).toBeLessThanOrEqual(4);
    expect(medianCut.palette.reduce((s, c) => s + c.weight, 0)).toBeCloseTo(1, 8);
    for (const c of medianCut.palette) {
      expect(Number.isFinite(c.r + c.g + c.b + c.weight)).toBe(true);
    }

    for (const [tw, th] of [[1, 1], [2, 3], [5, 1], [1, 7]] as const) {
      for (const mode of modes) {
        const tiny = generateSurrogate({
          width: tw,
          height: th,
          palette: quantized.palette,
          mode,
          rng,
        });
        expect(tiny.length).toBe(tw * th * 4);
        for (let o = 0; o < tiny.length; o++) {
          expect(Number.isFinite(tiny[o])).toBe(true);
        }
        for (let o = 3; o < tiny.length; o += 4) expect(tiny[o]).toBe(255);
      }
    }

    // Direct mosaic sanity: never mutates its surrogate input, alpha stays 255.
    const surrogate = generateSurrogate({
      width: 32,
      height: 24,
      palette: quantized.palette,
      mode: 'organic',
      rng,
    });
    const before = new Uint8ClampedArray(surrogate);
    for (const style of styles) {
      const mosaicked = applyMosaic(surrogate, 32, 24, style, 8, rng);
      expect(mosaicked.length).toBe(32 * 24 * 4);
      for (let o = 3; o < mosaicked.length; o += 4) {
        expect(mosaicked[o]).toBe(255);
      }
    }
    expect(surrogate).toEqual(before);
  });
});
