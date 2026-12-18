/**
 * Anti-Astra Mosaic core types.
 *
 * Everything in `src/core` is pure TypeScript and deliberately independent of
 * the DOM so the redaction engine can be unit-tested, audited and reused in
 * workers or other runtimes.
 */

/** Structural equivalent of the browser `ImageData` object. */
export interface ImageDataLike {
  width: number;
  height: number;
  /** Tightly packed RGBA bytes (`width * height * 4`). */
  data: Uint8ClampedArray;
}

export interface Point {
  x: number;
  y: number;
}

/** Axis-aligned rectangle selection in source-image pixel coordinates. */
export interface RectSelection {
  id: string;
  kind: 'rect';
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Freehand brush selection in source-image pixel coordinates. */
export interface BrushSelection {
  id: string;
  kind: 'brush';
  points: Array<{ x: number; y: number }>;
  /** Brush radius in source-image pixels. */
  radius: number;
}

export type SelectionRegion = RectSelection | BrushSelection;

/**
 * Synthetic replacement-image strategies.
 * All of them receive ONLY palette statistics, never original pixels.
 */
export type SurrogateMode = 'organic' | 'decoy-text' | 'voronoi' | 'entropy';

/** Mosaic styles applied AFTER the surrogate image has been generated. */
export type MosaicStyle = 'pixelate' | 'blur' | 'crystal';

export interface PaletteColor {
  r: number;
  g: number;
  b: number;
  /** Normalized probability mass; the palette sums to 1. */
  weight: number;
}

export interface RedactConfig {
  surrogateMode: SurrogateMode;
  mosaicStyle: MosaicStyle;
  /** Mosaic cell size in pixels, 6..48 in the UI. */
  blockSize: number;
  /** Number of dominant palette clusters K, 3..8 in the UI. */
  paletteSize: number;
  /** Relative palette-weight privacy jitter, 0..0.3. */
  weightJitter: number;
  /** Per-channel RGB jitter magnitude, 0..16 (default 6). */
  colorJitter: number;
  /** Rect / brush safety expansion in pixels, 0..16 in the UI. */
  safetyExpand: number;
  /** Enables the anti-ink-ratio guard for sparse high-contrast foreground. */
  antiInkRatioGuard: boolean;
}

/**
 * Audit report attached to every redacted region and to the whole pipeline.
 *
 * `originalPixelsDestroyedPct`, `architectureZeroSpatialInput` and
 * `csprngUsed` are literal types: the pipeline can only emit these values by
 * construction, so the report cannot silently claim a weaker guarantee.
 */
export interface SecurityAuditReport {
  originalPixelsDestroyedPct: 100;
  coveredPixels: number;
  paletteCount: number;
  inkGuardTriggered: boolean;
  /**
   * Largest absolute palette-weight change measured against the raw
   * quantized weights (privacy jitter and/or anti-ink resampling).
   */
  weightJitterApplied: number;
  architectureZeroSpatialInput: true;
  csprngUsed: true;
}

/** Aggregated report for all regions in one pipeline run. */
export interface PipelineSummary extends SecurityAuditReport {
  regionCount: number;
  inkGuardTriggeredRegions: number;
}

export interface RegionBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Per-region execution record produced by `redactImage`. */
export interface RegionRedactResult {
  regionId: string;
  kind: SelectionRegion['kind'];
  /** Clipped local bounding box (already includes `safetyExpand`). */
  bounds: RegionBounds;
  coveredPixels: number;
  /** Final perturbed palette (safe to display in an audit panel). */
  palette: PaletteColor[];
  audit: SecurityAuditReport;
}

export interface PipelineResult {
  width: number;
  height: number;
  /** Export-ready composite: hard-overwritten, mosaicked surrogate regions. */
  final: ImageDataLike;
  /**
   * X-Ray layer: the same composite but with pre-mosaic surrogate pixels in
   * redacted regions. Simulates an attacker who perfectly removes the mosaic.
   */
  decoyOnly: ImageDataLike;
  regions: RegionRedactResult[];
  audits: SecurityAuditReport[];
  summary: PipelineSummary;
}

/** Safe, conservative defaults used by both the UI and reusable callers. */
export const DEFAULT_REDACT_CONFIG: RedactConfig = {
  surrogateMode: 'organic',
  mosaicStyle: 'pixelate',
  blockSize: 16,
  paletteSize: 5,
  weightJitter: 0.1,
  colorJitter: 6,
  safetyExpand: 4,
  antiInkRatioGuard: true,
};

