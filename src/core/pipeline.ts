/**
 * Redaction pipeline orchestration.
 *
 * For every selection region the order is fixed:
 *   1. build a binary local mask (selection + safety expansion, clipped);
 *   2. extract a position-blind, perturbed global palette from masked pixels;
 *   3. synthesize a surrogate from size + palette only (`generateSurrogate`);
 *   4. mosaic the surrogate buffer (`applyMosaic`);
 *   5. hard-overwrite mask==1 pixels (no alpha blending, ever).
 */

import type {
  BrushSelection,
  ImageDataLike,
  MosaicStyle,
  PaletteColor,
  PipelineResult,
  PipelineSummary,
  RectSelection,
  RedactConfig,
  RegionBounds,
  RegionRedactResult,
  SecurityAuditReport,
  SelectionRegion,
  SurrogateMode,
} from './types';
import { DEFAULT_REDACT_CONFIG } from './types';
import { createCryptoRng, type CSPRNG } from './rng';
import { extractQuantizedPalette } from './palette';
import { generateSurrogate } from './surrogate';
import { applyMosaic } from './mosaic';

/**
 * Binary local mask for one region.
 * `x/y/width/height` are the clipped GLOBAL bounding box; `mask` is a tightly
 * packed local `width * height` array of 0/1 values.
 */
export interface SelectionMask {
  regionId: string;
  kind: SelectionRegion['kind'];
  x: number;
  y: number;
  width: number;
  height: number;
  bounds: RegionBounds;
  mask: Uint8Array;
  coveredPixels: number;
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function emptyMask(regionId: string, kind: SelectionRegion['kind']): SelectionMask {
  const bounds: RegionBounds = { x: 0, y: 0, width: 0, height: 0 };
  return {
    regionId,
    kind,
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    bounds,
    mask: new Uint8Array(0),
    coveredPixels: 0,
  };
}

function normalizedExpand(safetyExpand: number): number {
  const n = finiteOr(safetyExpand, 0);
  return Math.max(0, Math.min(2048, Math.round(n)));
}

/**
 * Builds the binary mask for a rectangle or brush selection.
 *
 * Rectangles are expanded by `safetyExpand` pixels on every side and clipped
 * to the image. Brush strokes are rasterized as capsule/disc unions with an
 * extra radius of `safetyExpand` (with a tiny conservative rasterization
 * allowance so no pixel inside the requested safe dilation is missed).
 */
export function buildSelectionMask(
  width: number,
  height: number,
  region: SelectionRegion,
  safetyExpand: number,
): SelectionMask {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 0 ||
    height < 0
  ) {
    throw new RangeError('buildSelectionMask: invalid dimensions.');
  }
  if (!region || (region.kind !== 'rect' && region.kind !== 'brush')) {
    throw new TypeError('buildSelectionMask: unsupported selection region.');
  }
  const expand = normalizedExpand(safetyExpand);

  if (region.kind === 'rect') {
    const r = region as RectSelection;
    if (
      !Number.isFinite(r.x) ||
      !Number.isFinite(r.y) ||
      !Number.isFinite(r.width) ||
      !Number.isFinite(r.height)
    ) {
      return emptyMask(region.id, 'rect');
    }
    const minX = Math.min(r.x, r.x + r.width);
    const maxX = Math.max(r.x, r.x + r.width);
    const minY = Math.min(r.y, r.y + r.height);
    const maxY = Math.max(r.y, r.y + r.height);
    if (maxX - minX <= 0 || maxY - minY <= 0) {
      return emptyMask(region.id, 'rect');
    }
    const gx0 = clamp(Math.floor(minX) - expand, 0, width);
    const gx1 = clamp(Math.ceil(maxX) + expand, 0, width);
    const gy0 = clamp(Math.floor(minY) - expand, 0, height);
    const gy1 = clamp(Math.ceil(maxY) + expand, 0, height);
    const mw = gx1 - gx0;
    const mh = gy1 - gy0;
    if (mw <= 0 || mh <= 0) return emptyMask(region.id, 'rect');
    const mask = new Uint8Array(mw * mh);
    mask.fill(1);
    const bounds: RegionBounds = { x: gx0, y: gy0, width: mw, height: mh };
    return {
      regionId: region.id,
      kind: 'rect',
      x: gx0,
      y: gy0,
      width: mw,
      height: mh,
      bounds,
      mask,
      coveredPixels: mw * mh,
    };
  }

  // ---- Brush ---------------------------------------------------------------
  const b = region as BrushSelection;
  const points = (Array.isArray(b.points) ? b.points : []).filter(
    (p) =>
      p &&
      Number.isFinite(p.x) &&
      Number.isFinite(p.y),
  );
  if (points.length === 0 || width === 0 || height === 0) {
    return emptyMask(region.id, 'brush');
  }
  const rawRadius = Math.max(0, finiteOr(b.radius, 0));
  const r = Math.max(0.5, rawRadius + expand);
  const step = Math.max(0.75, Math.min(2, r * 0.25));
  // The disc stamping radius is inflated by half a step to guarantee coverage
  // of the continuous capsule boundary (conservative superset).
  const stampR = r + step / 2;
  const padRadius = r + 2;

  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const padX0 = clamp(Math.floor(minX - padRadius), 0, width);
  const padX1 = clamp(Math.ceil(maxX + padRadius), 0, width);
  const padY0 = clamp(Math.floor(minY - padRadius), 0, height);
  const padY1 = clamp(Math.ceil(maxY + padRadius), 0, height);
  const pw = padX1 - padX0;
  const ph = padY1 - padY0;
  if (pw <= 0 || ph <= 0) return emptyMask(region.id, 'brush');
  const padded = new Uint8Array(pw * ph);

  const stampDisc = (cx: number, cy: number): void => {
    const gxStart = Math.max(padX0, Math.floor(cx - stampR - 0.5) - 1);
    const gxEnd = Math.min(padX1 - 1, Math.ceil(cx + stampR - 0.5) + 1);
    const gyStart = Math.max(padY0, Math.floor(cy - stampR - 0.5) - 1);
    const gyEnd = Math.min(padY1 - 1, Math.ceil(cy + stampR - 0.5) + 1);
    const r2 = stampR * stampR;
    for (let gy = gyStart; gy <= gyEnd; gy++) {
      const dy = gy + 0.5 - cy;
      const localRow = (gy - padY0) * pw;
      for (let gx = gxStart; gx <= gxEnd; gx++) {
        const dx = gx + 0.5 - cx;
        if (dx * dx + dy * dy <= r2) {
          padded[localRow + (gx - padX0)] = 1;
        }
      }
    }
  };

  let prev = points[0]!;
  stampDisc(prev.x, prev.y);
  for (let i = 1; i < points.length; i++) {
    const cur = points[i]!;
    const dx = cur.x - prev.x;
    const dy = cur.y - prev.y;
    const dist = Math.hypot(dx, dy);
    if (dist > 1e-9) {
      const steps = Math.max(1, Math.ceil(dist / step));
      for (let s = 1; s <= steps; s++) {
        const f = s / steps;
        stampDisc(prev.x + dx * f, prev.y + dy * f);
      }
    }
    prev = cur;
  }

  // Tighten the padded mask to its actual occupied bounding box.
  let minLx = pw;
  let minLy = ph;
  let maxLx = -1;
  let maxLy = -1;
  let covered = 0;
  for (let ly = 0; ly < ph; ly++) {
    const base = ly * pw;
    for (let lx = 0; lx < pw; lx++) {
      if (padded[base + lx] !== 1) continue;
      covered++;
      if (lx < minLx) minLx = lx;
      if (lx > maxLx) maxLx = lx;
      if (ly < minLy) minLy = ly;
      if (ly > maxLy) maxLy = ly;
    }
  }
  if (covered === 0 || maxLx < minLx || maxLy < minLy) {
    return emptyMask(region.id, 'brush');
  }
  const mw = maxLx - minLx + 1;
  const mh = maxLy - minLy + 1;
  const mask = new Uint8Array(mw * mh);
  for (let ly = 0; ly < mh; ly++) {
    const srcBase = (ly + minLy) * pw + minLx;
    mask.set(padded.subarray(srcBase, srcBase + mw), ly * mw);
  }
  const gx0 = padX0 + minLx;
  const gy0 = padY0 + minLy;
  const bounds: RegionBounds = { x: gx0, y: gy0, width: mw, height: mh };
  return {
    regionId: region.id,
    kind: 'brush',
    x: gx0,
    y: gy0,
    width: mw,
    height: mh,
    bounds,
    mask,
    coveredPixels: covered,
  };
}

interface ResolvedConfig {
  surrogateMode: SurrogateMode;
  mosaicStyle: MosaicStyle;
  blockSize: number;
  paletteSize: number;
  weightJitter: number;
  colorJitter: number;
  safetyExpand: number;
  antiInkRatioGuard: boolean;
}

function resolveConfig(config: RedactConfig): ResolvedConfig {
  const source: Partial<RedactConfig> = config ?? {};
  const modes: SurrogateMode[] = ['organic', 'decoy-text', 'voronoi', 'entropy'];
  const styles: MosaicStyle[] = ['pixelate', 'blur', 'crystal'];
  const surrogateMode = modes.includes(source.surrogateMode as SurrogateMode)
    ? (source.surrogateMode as SurrogateMode)
    : DEFAULT_REDACT_CONFIG.surrogateMode;
  const mosaicStyle = styles.includes(source.mosaicStyle as MosaicStyle)
    ? (source.mosaicStyle as MosaicStyle)
    : DEFAULT_REDACT_CONFIG.mosaicStyle;
  return {
    surrogateMode,
    mosaicStyle,
    blockSize: clamp(
      Math.round(finiteOr(source.blockSize, DEFAULT_REDACT_CONFIG.blockSize)),
      1,
      256,
    ),
    paletteSize: clamp(
      Math.round(finiteOr(source.paletteSize, DEFAULT_REDACT_CONFIG.paletteSize)),
      1,
      64,
    ),
    weightJitter: clamp(
      finiteOr(source.weightJitter, DEFAULT_REDACT_CONFIG.weightJitter),
      0,
      0.3,
    ),
    colorJitter: clamp(
      Math.round(finiteOr(source.colorJitter, DEFAULT_REDACT_CONFIG.colorJitter)),
      0,
      16,
    ),
    safetyExpand: clamp(
      Math.round(finiteOr(source.safetyExpand, DEFAULT_REDACT_CONFIG.safetyExpand)),
      0,
      64,
    ),
    antiInkRatioGuard:
      typeof source.antiInkRatioGuard === 'boolean'
        ? source.antiInkRatioGuard
        : DEFAULT_REDACT_CONFIG.antiInkRatioGuard,
  };
}

function makeAudit(
  coveredPixels: number,
  paletteCount: number,
  inkGuardTriggered: boolean,
  weightJitterApplied: number,
): SecurityAuditReport {
  return {
    originalPixelsDestroyedPct: 100,
    coveredPixels,
    paletteCount,
    inkGuardTriggered,
    weightJitterApplied,
    architectureZeroSpatialInput: true,
    csprngUsed: true,
  };
}

/**
 * Redacts all requested regions of `source`.
 *
 * Every region extracts its palette from the original `source` (so overlapping
 * regions stay deterministic in palette terms) and hard-overwrites mask pixels
 * in both outputs. If `rng` is omitted, a fresh CSPRNG is created for this call
 * only; nothing is seeded or persisted, so simply calling again produces a new
 * independent surrogate set.
 */
export function redactImage(
  source: ImageDataLike,
  regions: SelectionRegion[],
  config: RedactConfig,
  rng?: CSPRNG,
): PipelineResult {
  if (
    !source ||
    !Number.isInteger(source.width) ||
    !Number.isInteger(source.height) ||
    source.width < 0 ||
    source.height < 0
  ) {
    throw new RangeError('redactImage: invalid source image dimensions.');
  }
  const width = source.width;
  const height = source.height;
  const byteLength = width * height * 4;
  if (!source.data || source.data.length < byteLength) {
    throw new RangeError('redactImage: source pixel buffer is too small.');
  }
  const cfg = resolveConfig(config);
  const random = rng ?? createCryptoRng();
  const regionList = Array.isArray(regions) ? regions : [];

  const finalData = new Uint8ClampedArray(byteLength);
  finalData.set(source.data.subarray(0, byteLength));
  const decoyData = new Uint8ClampedArray(byteLength);
  decoyData.set(source.data.subarray(0, byteLength));
  const unionCovered = new Uint8Array(width * height);

  const regionResults: RegionRedactResult[] = [];
  const audits: SecurityAuditReport[] = [];

  for (const region of regionList) {
    if (!region) continue;
    const local = buildSelectionMask(width, height, region, cfg.safetyExpand);
    if (
      local.width === 0 ||
      local.height === 0 ||
      local.coveredPixels === 0
    ) {
      const audit = makeAudit(0, 0, false, 0);
      audits.push(audit);
      regionResults.push({
        regionId: region.id,
        kind: region.kind,
        bounds: { x: 0, y: 0, width: 0, height: 0 },
        coveredPixels: 0,
        palette: [],
        audit,
      });
      continue;
    }

    // 1) Global colour-only palette. Pack the masked local pixels into a
    //    local buffer so palette.ts only ever sees (mask, local colours).
    //    The original pixels are consumed here and NEVER forwarded to the
    //    surrogate generator.
    const localPixels = new Uint8ClampedArray(local.width * local.height * 4);
    for (let ly = 0; ly < local.height; ly++) {
      const localRow = ly * local.width;
      const globalRow = (local.y + ly) * width + local.x;
      for (let lx = 0; lx < local.width; lx++) {
        if (local.mask[localRow + lx] !== 1) continue;
        const so = (globalRow + lx) * 4;
        const lo = (localRow + lx) * 4;
        localPixels[lo] = source.data[so]!;
        localPixels[lo + 1] = source.data[so + 1]!;
        localPixels[lo + 2] = source.data[so + 2]!;
        localPixels[lo + 3] = 255;
      }
    }
    const extraction = extractQuantizedPalette(
      localPixels,
      local.mask,
      local.width,
      local.height,
      cfg.paletteSize,
      random,
      {
        antiInkRatioGuard: cfg.antiInkRatioGuard,
        weightJitter: cfg.weightJitter,
        colorJitter: cfg.colorJitter,
        algorithm: 'kmeans',
      },
    );
    const palette: PaletteColor[] = extraction.palette;

    // 2) Spatial-info-free surrogate: only dimensions + palette + mode + RNG.
    const surrogate = generateSurrogate({
      width: local.width,
      height: local.height,
      palette,
      mode: cfg.surrogateMode,
      rng: random,
    });

    // 3) Mosaic only the surrogate buffer.
    const mosaicked = applyMosaic(
      surrogate,
      local.width,
      local.height,
      cfg.mosaicStyle,
      cfg.blockSize,
      random,
    );

    // 4) 100% hard overwrite. No reads from `source` or `finalData` here.
    const mw = local.width;
    const mh = local.height;
    const bx = local.x;
    const by = local.y;
    let covered = 0;
    for (let ly = 0; ly < mh; ly++) {
      const localRow = ly * mw;
      const globalRow = (by + ly) * width + bx;
      for (let lx = 0; lx < mw; lx++) {
        if (local.mask[localRow + lx] !== 1) continue;
        const so = (localRow + lx) * 4;
        const go = (globalRow + lx) * 4;
        finalData[go] = mosaicked[so]!;
        finalData[go + 1] = mosaicked[so + 1]!;
        finalData[go + 2] = mosaicked[so + 2]!;
        finalData[go + 3] = 255;
        decoyData[go] = surrogate[so]!;
        decoyData[go + 1] = surrogate[so + 1]!;
        decoyData[go + 2] = surrogate[so + 2]!;
        decoyData[go + 3] = 255;
        unionCovered[globalRow + lx] = 1;
        covered++;
      }
    }

    const audit = makeAudit(
      covered,
      palette.length,
      extraction.inkGuardTriggered,
      extraction.maxWeightDelta,
    );
    audits.push(audit);
    regionResults.push({
      regionId: region.id,
      kind: region.kind,
      bounds: { x: local.x, y: local.y, width: mw, height: mh },
      coveredPixels: covered,
      palette,
      audit,
    });
  }

  let uniqueCovered = 0;
  for (let i = 0; i < unionCovered.length; i++) {
    if (unionCovered[i] === 1) uniqueCovered++;
  }
  let paletteCount = 0;
  let maxWeightDelta = 0;
  let anyGuard = false;
  let guardRegions = 0;
  for (const audit of audits) {
    paletteCount += audit.paletteCount;
    if (audit.weightJitterApplied > maxWeightDelta) {
      maxWeightDelta = audit.weightJitterApplied;
    }
    if (audit.inkGuardTriggered) {
      anyGuard = true;
      guardRegions++;
    }
  }
  const summary: PipelineSummary = {
    originalPixelsDestroyedPct: 100,
    coveredPixels: uniqueCovered,
    paletteCount,
    inkGuardTriggered: anyGuard,
    weightJitterApplied: maxWeightDelta,
    architectureZeroSpatialInput: true,
    csprngUsed: true,
    regionCount: audits.length,
    inkGuardTriggeredRegions: guardRegions,
  };

  return {
    width,
    height,
    final: { width, height, data: finalData },
    decoyOnly: { width, height, data: decoyData },
    regions: regionResults,
    audits,
    summary,
  };
}

/**
 * Convenience entry point for "shuffle again" / regenerate workflows. Each
 * call uses a brand-new CSPRNG stream (unless the caller injects one) and
 * never reuses a stored seed.
 */
export function redactRegionWithRegenerate(
  source: ImageDataLike,
  regions: SelectionRegion | SelectionRegion[],
  config: RedactConfig,
  rng?: CSPRNG,
): PipelineResult {
  const list = Array.isArray(regions) ? regions : [regions];
  return redactImage(source, list, config, rng ?? createCryptoRng());
}

export type {
  BrushSelection,
  ImageDataLike,
  MosaicStyle,
  PaletteColor,
  PipelineResult,
  PipelineSummary,
  RectSelection,
  RedactConfig,
  RegionBounds,
  RegionRedactResult,
  SecurityAuditReport,
  SelectionRegion,
  SurrogateMode,
} from './types';
export type { CSPRNG } from './rng';
