/**
 * Canvas workspace controller: view transform, layered rendering
 * (final / X-Ray / split), selection drawing, hit-testing, pan & zoom and
 * overlay contours. It never touches the redaction pipeline directly; the app
 * passes selections/results in and receives new-region callbacks out.
 */

import type {
  BrushSelection,
  ImageDataLike,
  PipelineResult,
  Point,
  RectSelection,
  SelectionRegion,
} from '../core/types';

export type ViewMode = 'final' | 'xray' | 'split';
export type StageTool = 'rect' | 'brush' | 'pan';
export type NewSelectionRegion =
  | Omit<RectSelection, 'id'>
  | Omit<BrushSelection, 'id'>;

export interface CanvasStageOptions {
  canvas: HTMLCanvasElement;
  splitUi: HTMLElement;
  splitDivider: HTMLElement;
  onAddRegion: (region: NewSelectionRegion) => void;
  onSelectRegion: (id: string | null) => void;
  onZoomChange?: (zoom: number) => void;
}

type Interaction = 'idle' | 'pan' | 'rect' | 'brush';

const MIN_ZOOM = 0.01;
const MAX_ZOOM = 32;
const ACCENT = '#22d3ee';
const ACCENT_SOFT = 'rgba(125, 211, 252, 0.56)';
const ACCENT_FILL = 'rgba(34, 211, 238, 0.10)';
const ACCENT_FILL_SOFT = 'rgba(34, 211, 238, 0.04)';
const SAFETY = '#fbbf24';
const SAFETY_SOFT = 'rgba(251, 191, 36, 0.5)';

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function normalizeRect(r: { x: number; y: number; width: number; height: number }) {
  const x = Math.min(r.x, r.x + r.width);
  const y = Math.min(r.y, r.y + r.height);
  return {
    x,
    y,
    width: Math.abs(r.width),
    height: Math.abs(r.height),
  };
}

function distancePointToSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 1e-12) return Math.hypot(px - ax, py - ay);
  let t = ((px - ax) * dx + (py - ay) * dy) / len2;
  t = clamp(t, 0, 1);
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}

function paintCanvasFromImageData(canvas: HTMLCanvasElement, image: ImageDataLike): void {
  canvas.width = image.width;
  canvas.height = image.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const img = ctx.createImageData(image.width, image.height);
  img.data.set(image.data.subarray(0, image.width * image.height * 4));
  ctx.putImageData(img, 0, 0);
}

function clearDetachedCanvas(canvas: HTMLCanvasElement): void {
  const ctx = canvas.getContext('2d');
  if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
}

export class CanvasStage {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly splitUi: HTMLElement;
  private readonly splitDivider: HTMLElement;
  private readonly onAddRegion: (region: NewSelectionRegion) => void;
  private readonly onSelectRegion: (id: string | null) => void;
  private readonly onZoomChange?: (zoom: number) => void;

  private readonly sourceCanvas = document.createElement('canvas');
  private readonly finalCanvas = document.createElement('canvas');
  private readonly decoyCanvas = document.createElement('canvas');

  private source: ImageDataLike | null = null;
  private result: PipelineResult | null = null;
  private selections: SelectionRegion[] = [];
  private selectedId: string | null = null;

  private viewMode: ViewMode = 'final';
  private tool: StageTool = 'rect';
  private safetyExpand = 4;
  private brushRadius = 18;
  private splitRatio = 0.5;
  private spaceDown = false;

  private zoom = 1;
  private panX = 0;
  private panY = 0;
  private pendingFit = false;

  private interaction: Interaction = 'idle';
  private activePointerId: number | null = null;
  private panStartClient = { x: 0, y: 0 };
  private panStartOffset = { x: 0, y: 0 };
  private drawStartClient = { x: 0, y: 0 };
  private drawStartImage = { x: 0, y: 0 };
  private movedScreen = 0;
  private previewRect: { x: number; y: number; width: number; height: number } | null = null;
  private previewBrush: { points: Point[]; radius: number } | null = null;

  private splitDragging = false;
  private readonly resizeObserver: ResizeObserver | null = null;

  constructor(options: CanvasStageOptions) {
    this.canvas = options.canvas;
    this.splitUi = options.splitUi;
    this.splitDivider = options.splitDivider;
    this.onAddRegion = options.onAddRegion;
    this.onSelectRegion = options.onSelectRegion;
    this.onZoomChange = options.onZoomChange;

    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('CanvasStage: 2D context unavailable.');
    this.ctx = ctx;

    this.canvas.addEventListener('pointerdown', this.handlePointerDown);
    this.canvas.addEventListener('pointermove', this.handlePointerMove);
    this.canvas.addEventListener('pointerup', this.handlePointerUp);
    this.canvas.addEventListener('pointercancel', this.handlePointerCancel);
    this.canvas.addEventListener('wheel', this.handleWheel, { passive: false });
    this.splitDivider.addEventListener('pointerdown', this.handleSplitPointerDown);
    window.addEventListener('keydown', this.handleKeyDown);
    window.addEventListener('keyup', this.handleKeyUp);
    window.addEventListener('blur', this.handleWindowBlur);

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        if (this.pendingFit || this.source) this.render();
      });
      this.resizeObserver.observe(this.canvas.parentElement ?? this.canvas);
    } else {
      this.resizeObserver = null;
      window.addEventListener('resize', () => this.render());
    }
    this.updateSplitUi();
    this.updateCursor();
  }

  // ---- Public state setters ------------------------------------------------

  setSource(image: ImageDataLike | null): void {
    this.source = image;
    this.result = null;
    this.cancelActiveInteraction();
    if (image) {
      paintCanvasFromImageData(this.sourceCanvas, image);
      this.finalCanvas.width = image.width;
      this.finalCanvas.height = image.height;
      this.decoyCanvas.width = image.width;
      this.decoyCanvas.height = image.height;
      clearDetachedCanvas(this.finalCanvas);
      clearDetachedCanvas(this.decoyCanvas);
      this.pendingFit = true;
    } else {
      this.finalCanvas.width = 0;
      this.finalCanvas.height = 0;
      this.decoyCanvas.width = 0;
      this.decoyCanvas.height = 0;
      this.sourceCanvas.width = 0;
      this.sourceCanvas.height = 0;
      this.pendingFit = false;
    }
    this.updateSplitUi();
    this.updateCursor();
    this.render();
  }

  setResult(result: PipelineResult | null): void {
    this.result = result;
    if (result) {
      paintCanvasFromImageData(this.finalCanvas, result.final);
      paintCanvasFromImageData(this.decoyCanvas, result.decoyOnly);
    } else {
      clearDetachedCanvas(this.finalCanvas);
      clearDetachedCanvas(this.decoyCanvas);
    }
    this.render();
  }

  setSelections(selections: SelectionRegion[], selectedId: string | null): void {
    this.selections = selections;
    this.selectedId = selectedId;
    this.render();
  }

  setViewMode(mode: ViewMode): void {
    this.viewMode = mode;
    this.updateSplitUi();
    this.render();
  }

  setTool(tool: StageTool): void {
    this.tool = tool;
    this.updateCursor();
  }

  setConfigView(safetyExpand: number, brushRadius: number): void {
    this.safetyExpand = Math.max(0, safetyExpand);
    this.brushRadius = Math.max(0.5, brushRadius);
    this.render();
  }

  setSpacePan(down: boolean): void {
    if (this.spaceDown === down) return;
    this.spaceDown = down;
    this.updateCursor();
  }

  // ---- Public view actions -------------------------------------------------

  fit(): void {
    if (!this.source) return;
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    this.computeFit(rect.width, rect.height);
    this.pendingFit = false;
    this.render();
  }

  zoomBy(factor: number): void {
    if (!this.source) return;
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    this.zoomAt(rect.width / 2, rect.height / 2, factor);
  }

  getZoom(): number {
    return this.zoom;
  }

  // ---- Rendering -----------------------------------------------------------

  render(): void {
    const rect = this.canvas.getBoundingClientRect();
    const cssW = rect.width;
    const cssH = rect.height;
    if (cssW <= 0 || cssH <= 0) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    const bw = Math.max(1, Math.round(cssW * dpr));
    const bh = Math.max(1, Math.round(cssH * dpr));
    if (this.canvas.width !== bw || this.canvas.height !== bh) {
      this.canvas.width = bw;
      this.canvas.height = bh;
    }
    const ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, bw, bh);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    if (!this.source) {
      this.updateSplitUi();
      return;
    }
    if (this.pendingFit) {
      this.pendingFit = false;
      this.computeFit(cssW, cssH);
    }

    const src = this.source;
    const dispW = src.width * this.zoom;
    const dispH = src.height * this.zoom;
    const sx = this.panX;
    const sy = this.panY;

    ctx.imageSmoothingEnabled = this.zoom < 1.5;
    ctx.imageSmoothingQuality = 'high';

    if (this.viewMode === 'split') {
      // Left = original (Before), right = final mosaic (After).
      if (this.result) {
        ctx.drawImage(this.finalCanvas, sx, sy, dispW, dispH);
      } else {
        ctx.drawImage(this.sourceCanvas, sx, sy, dispW, dispH);
      }
      const dividerX = cssW * this.splitRatio;
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, dividerX, cssH);
      ctx.clip();
      ctx.drawImage(this.sourceCanvas, sx, sy, dispW, dispH);
      ctx.restore();
    } else if (this.viewMode === 'xray' && this.result) {
      ctx.drawImage(this.decoyCanvas, sx, sy, dispW, dispH);
    } else if (this.result) {
      ctx.drawImage(this.finalCanvas, sx, sy, dispW, dispH);
    } else {
      ctx.drawImage(this.sourceCanvas, sx, sy, dispW, dispH);
    }

    // Thin frame around the image content.
    ctx.save();
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.28)';
    ctx.lineWidth = 1;
    ctx.strokeRect(sx - 0.5, sy - 0.5, dispW + 1, dispH + 1);
    ctx.restore();

    this.drawSelectionOverlays(ctx);
    this.drawActivePreview(ctx);
    this.updateSplitUi();
  }

  private computeFit(cssW: number, cssH: number): void {
    const src = this.source;
    if (!src) return;
    const pad = 28;
    const availW = Math.max(1, cssW - pad * 2);
    const availH = Math.max(1, cssH - pad * 2);
    const fitZoom = Math.min(availW / src.width, availH / src.height);
    this.zoom = clamp(Number.isFinite(fitZoom) ? fitZoom : 1, MIN_ZOOM, 8);
    this.panX = (cssW - src.width * this.zoom) / 2;
    this.panY = (cssH - src.height * this.zoom) / 2;
    this.notifyZoom();
  }

  private notifyZoom(): void {
    if (this.onZoomChange) this.onZoomChange(this.zoom);
  }

  private zoomAt(cssX: number, cssY: number, factor: number): void {
    if (!this.source) return;
    const newZoom = clamp(this.zoom * factor, MIN_ZOOM, MAX_ZOOM);
    if (newZoom === this.zoom) return;
    const imgX = (cssX - this.panX) / this.zoom;
    const imgY = (cssY - this.panY) / this.zoom;
    this.zoom = newZoom;
    this.panX = cssX - imgX * newZoom;
    this.panY = cssY - imgY * newZoom;
    this.notifyZoom();
    this.render();
  }

  private imageToScreen(x: number, y: number): { x: number; y: number } {
    return { x: this.panX + x * this.zoom, y: this.panY + y * this.zoom };
  }

  private clientToImage(clientX: number, clientY: number): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: (clientX - rect.left - this.panX) / this.zoom,
      y: (clientY - rect.top - this.panY) / this.zoom,
    };
  }

  // ---- Overlay drawing -----------------------------------------------------

  private drawSelectionOverlays(ctx: CanvasRenderingContext2D): void {
    const ordered = [
      ...this.selections.filter((s) => s.id !== this.selectedId),
      ...this.selections.filter((s) => s.id === this.selectedId),
    ];
    for (const region of ordered) {
      const selected = region.id === this.selectedId;
      if (region.kind === 'rect') {
        this.drawRectRegion(ctx, region, selected);
      } else {
        this.drawBrushRegion(ctx, region, selected);
      }
    }
  }

  private drawRectRegion(
    ctx: CanvasRenderingContext2D,
    region: RectSelection,
    selected: boolean,
  ): void {
    const src = this.source;
    if (!src) return;
    const r = normalizeRect(region);
    if (r.width <= 0 || r.height <= 0) return;

    // Dashed safety-expansion contour (preview only, never exported).
    if (this.safetyExpand > 0) {
      const ex0 = clamp(r.x - this.safetyExpand, 0, src.width);
      const ey0 = clamp(r.y - this.safetyExpand, 0, src.height);
      const ex1 = clamp(r.x + r.width + this.safetyExpand, 0, src.width);
      const ey1 = clamp(r.y + r.height + this.safetyExpand, 0, src.height);
      if (ex1 > ex0 && ey1 > ey0) {
        const a = this.imageToScreen(ex0, ey0);
        const b = this.imageToScreen(ex1, ey1);
        ctx.save();
        ctx.setLineDash([6, 4]);
        ctx.lineWidth = selected ? 1.6 : 1.15;
        ctx.strokeStyle = selected ? SAFETY : SAFETY_SOFT;
        if (selected) {
          ctx.fillStyle = 'rgba(251, 191, 36, 0.035)';
          ctx.fillRect(a.x, a.y, b.x - a.x, b.y - a.y);
        }
        ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y);
        ctx.restore();
      }
    }

    const p0 = this.imageToScreen(r.x, r.y);
    const p1 = this.imageToScreen(r.x + r.width, r.y + r.height);
    const w = p1.x - p0.x;
    const h = p1.y - p0.y;
    ctx.save();
    ctx.fillStyle = selected ? ACCENT_FILL : ACCENT_FILL_SOFT;
    ctx.fillRect(p0.x, p0.y, w, h);
    ctx.lineWidth = selected ? 2 : 1.25;
    ctx.strokeStyle = selected ? ACCENT : ACCENT_SOFT;
    ctx.strokeRect(p0.x, p0.y, w, h);
    if (selected && w > 14 && h > 14) {
      // Small corner ticks for the selected region.
      const tick = 4;
      ctx.fillStyle = ACCENT;
      ctx.fillRect(p0.x - tick / 2, p0.y - tick / 2, tick, tick);
      ctx.fillRect(p1.x - tick / 2, p0.y - tick / 2, tick, tick);
      ctx.fillRect(p0.x - tick / 2, p1.y - tick / 2, tick, tick);
      ctx.fillRect(p1.x - tick / 2, p1.y - tick / 2, tick, tick);
    }
    ctx.restore();
  }

  private drawBrushRegion(
    ctx: CanvasRenderingContext2D,
    region: BrushSelection,
    selected: boolean,
  ): void {
    const src = this.source;
    if (!src || region.points.length === 0) return;
    const screenPts = region.points.map((p) => this.imageToScreen(p.x, p.y));
    const imgRect = this.imageRectOnScreen();
    ctx.save();
    // Brush masks are clipped to the image bounds in the engine.
    ctx.beginPath();
    ctx.rect(imgRect.x, imgRect.y, imgRect.w, imgRect.h);
    ctx.clip();

    const actualColor = selected ? ACCENT : ACCENT_SOFT;
    const fill = selected ? ACCENT_FILL : ACCENT_FILL_SOFT;
    const radiusPx = Math.max(0.5, region.radius * this.zoom);

    // Safety-expansion contour (dashed amber).
    if (this.safetyExpand > 0) {
      ctx.save();
      ctx.setLineDash([6, 4]);
      ctx.lineWidth = selected ? 1.6 : 1.15;
      ctx.strokeStyle = selected ? SAFETY : SAFETY_SOFT;
      ctx.lineJoin = 'round';
      this.traceBrushOutline(ctx, screenPts, radiusPx + this.safetyExpand * this.zoom);
      ctx.stroke();
      ctx.restore();
    }

    // Translucent capsule fill (union of discs, accurate round caps/joins).
    ctx.save();
    ctx.fillStyle = fill;
    ctx.strokeStyle = fill;
    ctx.lineWidth = radiusPx * 2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (screenPts.length === 1) {
      ctx.beginPath();
      ctx.arc(screenPts[0]!.x, screenPts[0]!.y, radiusPx, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.beginPath();
      ctx.moveTo(screenPts[0]!.x, screenPts[0]!.y);
      for (let i = 1; i < screenPts.length; i++) {
        ctx.lineTo(screenPts[i]!.x, screenPts[i]!.y);
      }
      ctx.stroke();
    }
    ctx.restore();

    // Actual brush contour (solid).
    ctx.save();
    ctx.lineWidth = selected ? 1.75 : 1.1;
    ctx.strokeStyle = actualColor;
    ctx.lineJoin = 'round';
    this.traceBrushOutline(ctx, screenPts, radiusPx);
    ctx.stroke();
    ctx.restore();
    ctx.restore();
  }

  /**
   * Traces an approximate round-capsule buffer outline around a polyline.
   * The path is used only for translucent overlays and dashed safety contours.
   */
  private traceBrushOutline(
    ctx: CanvasRenderingContext2D,
    pts: Array<{ x: number; y: number }>,
    radius: number,
  ): void {
    if (pts.length === 0) return;
    const R = Math.max(0.25, radius);
    ctx.beginPath();
    if (pts.length === 1) {
      ctx.arc(pts[0]!.x, pts[0]!.y, R, 0, Math.PI * 2);
      return;
    }
    const segNormals: Array<{ x: number; y: number; angle: number }> = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i]!;
      const b = pts[i + 1]!;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy);
      if (len < 1e-6) {
        segNormals.push({ x: 0, y: 1, angle: Math.PI / 2 });
        continue;
      }
      const nx = -dy / len;
      const ny = dx / len;
      segNormals.push({ x: nx, y: ny, angle: Math.atan2(ny, nx) });
    }
    const n = pts.length;
    const offsets: Array<{ nx: number; ny: number }> = [];
    for (let i = 0; i < n; i++) {
      if (i === 0) {
        offsets.push({ nx: segNormals[0]!.x, ny: segNormals[0]!.y });
      } else if (i === n - 1) {
        const last = segNormals[segNormals.length - 1]!;
        offsets.push({ nx: last.x, ny: last.y });
      } else {
        const prev = segNormals[i - 1]!;
        const cur = segNormals[i]!;
        const mx = prev.x + cur.x;
        const my = prev.y + cur.y;
        const mlen = Math.hypot(mx, my);
        if (mlen < 1e-6) {
          offsets.push({ nx: cur.x, ny: cur.y });
        } else {
          const ux = mx / mlen;
          const uy = my / mlen;
          const dot = ux * cur.x + uy * cur.y;
          const miter = Math.min(1.8, 1 / Math.max(0.45, dot));
          offsets.push({ nx: ux * miter, ny: uy * miter });
        }
      }
    }
    const left = pts.map((p, i) => ({
      x: p.x + offsets[i]!.nx * R,
      y: p.y + offsets[i]!.ny * R,
    }));
    const right = pts.map((p, i) => ({
      x: p.x - offsets[i]!.nx * R,
      y: p.y - offsets[i]!.ny * R,
    }));
    const startAngle = segNormals[0]!.angle;
    const endAngle = segNormals[segNormals.length - 1]!.angle;
    const first = pts[0]!;
    const last = pts[n - 1]!;

    ctx.moveTo(left[0]!.x, left[0]!.y);
    for (let i = 1; i < n; i++) ctx.lineTo(left[i]!.x, left[i]!.y);
    // End cap: sweep from the left offset around the forward tip.
    ctx.arc(last.x, last.y, R, endAngle, endAngle - Math.PI, true);
    for (let i = n - 1; i >= 0; i--) ctx.lineTo(right[i]!.x, right[i]!.y);
    // Start cap: sweep from the right offset around the rear tip.
    ctx.arc(first.x, first.y, R, startAngle + Math.PI, startAngle, true);
    ctx.closePath();
  }

  private imageRectOnScreen(): { x: number; y: number; w: number; h: number } {
    const src = this.source;
    if (!src) return { x: 0, y: 0, w: 0, h: 0 };
    const p = this.imageToScreen(0, 0);
    return { x: p.x, y: p.y, w: src.width * this.zoom, h: src.height * this.zoom };
  }

  private drawActivePreview(ctx: CanvasRenderingContext2D): void {
    if (this.interaction === 'rect' && this.previewRect) {
      const r = normalizeRect(this.previewRect);
      const p0 = this.imageToScreen(r.x, r.y);
      const p1 = this.imageToScreen(r.x + r.width, r.y + r.height);
      ctx.save();
      ctx.fillStyle = 'rgba(34, 211, 238, 0.12)';
      ctx.fillRect(p0.x, p0.y, p1.x - p0.x, p1.y - p0.y);
      ctx.setLineDash([5, 3]);
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = ACCENT;
      ctx.strokeRect(p0.x, p0.y, p1.x - p0.x, p1.y - p0.y);
      ctx.restore();
    } else if (this.interaction === 'brush' && this.previewBrush) {
      const src = this.source;
      if (!src) return;
      const pts = this.previewBrush.points.map((p) => this.imageToScreen(p.x, p.y));
      if (pts.length === 0) return;
      const imgRect = this.imageRectOnScreen();
      const radiusPx = Math.max(0.5, this.previewBrush.radius * this.zoom);
      ctx.save();
      ctx.beginPath();
      ctx.rect(imgRect.x, imgRect.y, imgRect.w, imgRect.h);
      ctx.clip();
      ctx.fillStyle = 'rgba(34, 211, 238, 0.16)';
      ctx.strokeStyle = 'rgba(34, 211, 238, 0.16)';
      ctx.lineWidth = radiusPx * 2;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      if (pts.length === 1) {
        ctx.beginPath();
        ctx.arc(pts[0]!.x, pts[0]!.y, radiusPx, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.moveTo(pts[0]!.x, pts[0]!.y);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i]!.x, pts[i]!.y);
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  // ---- Cursor / split UI ---------------------------------------------------

  private updateCursor(): void {
    if (!this.source) {
      this.canvas.style.cursor = 'default';
      return;
    }
    if (this.interaction === 'pan') {
      this.canvas.style.cursor = 'grabbing';
    } else if (this.spaceDown || this.tool === 'pan') {
      this.canvas.style.cursor = 'grab';
    } else {
      this.canvas.style.cursor = 'crosshair';
    }
  }

  private updateSplitUi(): void {
    const show = this.viewMode === 'split' && this.source !== null;
    this.splitUi.hidden = !show;
    if (show) {
      this.splitUi.style.display = 'block';
      this.splitDivider.style.left = `${(this.splitRatio * 100).toFixed(4)}%`;
    } else {
      this.splitUi.style.display = '';
    }
  }

  // ---- Pointer interaction -------------------------------------------------

  private handlePointerDown = (e: PointerEvent): void => {
    if (!this.source) return;
    const wantsPan =
      e.button === 1 || (e.button === 0 && (this.tool === 'pan' || this.spaceDown));
    if (e.button !== 0 && e.button !== 1) return;
    if (wantsPan) {
      e.preventDefault();
      this.interaction = 'pan';
      this.activePointerId = e.pointerId;
      try {
        this.canvas.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      this.panStartClient = { x: e.clientX, y: e.clientY };
      this.panStartOffset = { x: this.panX, y: this.panY };
      this.updateCursor();
      return;
    }
    if (this.tool !== 'rect' && this.tool !== 'brush') return;

    const raw = this.clientToImage(e.clientX, e.clientY);
    const src = this.source;
    if (raw.x < 0 || raw.x > src.width || raw.y < 0 || raw.y > src.height) {
      return;
    }
    e.preventDefault();
    const start = {
      x: clamp(raw.x, 0, src.width),
      y: clamp(raw.y, 0, src.height),
    };
    this.interaction = this.tool;
    this.activePointerId = e.pointerId;
    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    this.drawStartClient = { x: e.clientX, y: e.clientY };
    this.drawStartImage = start;
    this.movedScreen = 0;
    this.previewRect = null;
    this.previewBrush =
      this.tool === 'brush'
        ? { points: [{ x: start.x, y: start.y }], radius: this.brushRadius }
        : null;
    this.updateCursor();
  };

  private handlePointerMove = (e: PointerEvent): void => {
    if (this.interaction === 'idle' || e.pointerId !== this.activePointerId) return;
    if (this.interaction === 'pan') {
      this.panX = this.panStartOffset.x + (e.clientX - this.panStartClient.x);
      this.panY = this.panStartOffset.y + (e.clientY - this.panStartClient.y);
      this.render();
      return;
    }
    const src = this.source;
    if (!src) return;
    this.movedScreen = Math.max(
      this.movedScreen,
      Math.hypot(e.clientX - this.drawStartClient.x, e.clientY - this.drawStartClient.y),
    );
    const raw = this.clientToImage(e.clientX, e.clientY);
    const p = {
      x: clamp(raw.x, 0, src.width),
      y: clamp(raw.y, 0, src.height),
    };
    if (this.interaction === 'rect') {
      this.previewRect = {
        x: this.drawStartImage.x,
        y: this.drawStartImage.y,
        width: p.x - this.drawStartImage.x,
        height: p.y - this.drawStartImage.y,
      };
      this.render();
    } else if (this.interaction === 'brush' && this.previewBrush) {
      const pts = this.previewBrush.points;
      const last = pts[pts.length - 1]!;
      const step = Math.max(0.5 / this.zoom, Math.min(2, this.brushRadius * 0.16));
      if (Math.hypot(p.x - last.x, p.y - last.y) >= step) {
        pts.push(p);
        this.render();
      }
    }
  };

  private handlePointerUp = (e: PointerEvent): void => {
    if (this.interaction === 'idle' || e.pointerId !== this.activePointerId) return;
    try {
      if (this.canvas.hasPointerCapture(e.pointerId)) {
        this.canvas.releasePointerCapture(e.pointerId);
      }
    } catch {
      /* ignore */
    }
    if (this.interaction === 'pan') {
      this.interaction = 'idle';
      this.activePointerId = null;
      this.updateCursor();
      return;
    }

    const src = this.source;
    if (!src) {
      this.cancelActiveInteraction();
      return;
    }
    const wasDrag = this.movedScreen >= 3;
    const raw = this.clientToImage(e.clientX, e.clientY);
    const end = {
      x: clamp(raw.x, 0, src.width),
      y: clamp(raw.y, 0, src.height),
    };

    if (this.interaction === 'rect') {
      const preview = this.previewRect;
      this.previewRect = null;
      this.interaction = 'idle';
      this.activePointerId = null;
      this.updateCursor();
      if (wasDrag && preview) {
        const r = normalizeRect(preview);
        const x0 = clamp(Math.round(r.x), 0, src.width);
        const y0 = clamp(Math.round(r.y), 0, src.height);
        const x1 = clamp(Math.round(r.x + r.width), 0, src.width);
        const y1 = clamp(Math.round(r.y + r.height), 0, src.height);
        const width = x1 - x0;
        const height = y1 - y0;
        if (width >= 1 && height >= 1) {
          this.onAddRegion({ kind: 'rect', x: x0, y: y0, width, height });
          return;
        }
      }
      // Treat as a click: select the topmost region under the cursor, or clear.
      const hit = this.hitTestRegion(this.drawStartImage.x, this.drawStartImage.y);
      this.onSelectRegion(hit ? hit.id : null);
      return;
    }

    if (this.interaction === 'brush') {
      const preview = this.previewBrush;
      this.previewBrush = null;
      this.interaction = 'idle';
      this.activePointerId = null;
      this.updateCursor();
      if (wasDrag && preview) {
        const pts = preview.points;
        const last = pts[pts.length - 1]!;
        if (Math.hypot(end.x - last.x, end.y - last.y) > 0.05) pts.push(end);
        const rounded = pts.map((p) => ({
          x: Math.round(p.x * 100) / 100,
          y: Math.round(p.y * 100) / 100,
        }));
        this.onAddRegion({
          kind: 'brush',
          points: rounded,
          radius: this.brushRadius,
        });
        return;
      }
      const hit = this.hitTestRegion(this.drawStartImage.x, this.drawStartImage.y);
      if (hit) {
        this.onSelectRegion(hit.id);
      } else {
        // A tap with the brush on empty space paints a single round dab.
        this.onAddRegion({
          kind: 'brush',
          points: [
            {
              x: Math.round(this.drawStartImage.x * 100) / 100,
              y: Math.round(this.drawStartImage.y * 100) / 100,
            },
          ],
          radius: this.brushRadius,
        });
      }
    }
  };

  private handlePointerCancel = (e: PointerEvent): void => {
    if (e.pointerId !== this.activePointerId) return;
    this.cancelActiveInteraction();
  };

  private cancelActiveInteraction(): void {
    if (this.activePointerId !== null) {
      try {
        if (this.canvas.hasPointerCapture(this.activePointerId)) {
          this.canvas.releasePointerCapture(this.activePointerId);
        }
      } catch {
        /* ignore */
      }
    }
    this.interaction = 'idle';
    this.activePointerId = null;
    this.previewRect = null;
    this.previewBrush = null;
    this.movedScreen = 0;
    this.updateCursor();
  }

  private handleWheel = (e: WheelEvent): void => {
    if (!this.source) return;
    e.preventDefault();
    const rect = this.canvas.getBoundingClientRect();
    const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    const factor = Math.exp(-delta * 0.0012);
    this.zoomAt(e.clientX - rect.left, e.clientY - rect.top, clamp(factor, 0.5, 2));
  };

  private hitTestRegion(ix: number, iy: number): SelectionRegion | null {
    const tolerance = Math.max(2 / this.zoom, 0.5);
    for (let i = this.selections.length - 1; i >= 0; i--) {
      const s = this.selections[i]!;
      if (s.kind === 'rect') {
        const r = normalizeRect(s);
        if (ix >= r.x && ix <= r.x + r.width && iy >= r.y && iy <= r.y + r.height) {
          return s;
        }
      } else {
        const pts = s.points;
        if (pts.length === 0) continue;
        const limit = s.radius + tolerance;
        if (pts.length === 1) {
          if (Math.hypot(ix - pts[0]!.x, iy - pts[0]!.y) <= limit) return s;
          continue;
        }
        for (let k = 0; k < pts.length - 1; k++) {
          const a = pts[k]!;
          const b = pts[k + 1]!;
          if (distancePointToSegment(ix, iy, a.x, a.y, b.x, b.y) <= limit) return s;
        }
      }
    }
    return null;
  }

  // ---- Split slider --------------------------------------------------------

  private handleSplitPointerDown = (e: PointerEvent): void => {
    if (e.button !== 0 || this.viewMode !== 'split' || !this.source) return;
    e.preventDefault();
    e.stopPropagation();
    this.splitDragging = true;
    this.splitDivider.classList.add('dragging');
    window.addEventListener('pointermove', this.handleSplitPointerMove);
    window.addEventListener('pointerup', this.handleSplitPointerUp);
    window.addEventListener('pointercancel', this.handleSplitPointerUp);
  };

  private handleSplitPointerMove = (e: PointerEvent): void => {
    if (!this.splitDragging) return;
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0) return;
    this.splitRatio = clamp((e.clientX - rect.left) / rect.width, 0.03, 0.97);
    this.updateSplitUi();
    this.render();
  };

  private handleSplitPointerUp = (): void => {
    if (!this.splitDragging) return;
    this.splitDragging = false;
    this.splitDivider.classList.remove('dragging');
    window.removeEventListener('pointermove', this.handleSplitPointerMove);
    window.removeEventListener('pointerup', this.handleSplitPointerUp);
    window.removeEventListener('pointercancel', this.handleSplitPointerUp);
  };

  // ---- Keyboard (Space temporary pan) --------------------------------------

  private handleKeyDown = (e: KeyboardEvent): void => {
    if (e.code !== 'Space') return;
    if (isTypingTarget(e.target)) return;
    if (!this.source) return;
    e.preventDefault();
    this.setSpacePan(true);
  };

  private handleKeyUp = (e: KeyboardEvent): void => {
    if (e.code !== 'Space') return;
    if (isTypingTarget(e.target)) return;
    this.setSpacePan(false);
  };

  private handleWindowBlur = (): void => {
    this.spaceDown = false;
    this.updateCursor();
  };
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}
