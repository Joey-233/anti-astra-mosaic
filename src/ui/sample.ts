/**
 * Built-in, 100% client-side demo fixture. Drawn entirely with Canvas 2D
 * primitives and system fonts — no external image, font or network resource.
 * All names / numbers are obviously fictional.
 */

import type { ImageDataLike, RegionBounds } from '../core/types';
import type { Locale } from './i18n';

export interface SampleImage {
  image: ImageDataLike;
  suggestedRects: RegionBounds[];
}

function roundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

export function createSampleImage(locale: Locale): SampleImage {
  const W = 960;
  const H = 600;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas 2D is unavailable.');

  const sans =
    '"Segoe UI", "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", Arial, sans-serif';
  const mono =
    '"Cascadia Mono", "JetBrains Mono", Consolas, "Courier New", monospace';

  // ---- Dark studio backdrop ------------------------------------------------
  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, '#0c2430');
  bg.addColorStop(0.52, '#0a1119');
  bg.addColorStop(1, '#121827');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  const glowA = ctx.createRadialGradient(840, 70, 10, 840, 70, 420);
  glowA.addColorStop(0, 'rgba(34, 211, 238, 0.32)');
  glowA.addColorStop(1, 'rgba(34, 211, 238, 0)');
  ctx.fillStyle = glowA;
  ctx.fillRect(0, 0, W, H);

  const glowB = ctx.createRadialGradient(70, 560, 10, 70, 560, 360);
  glowB.addColorStop(0, 'rgba(245, 158, 11, 0.26)');
  glowB.addColorStop(1, 'rgba(245, 158, 11, 0)');
  ctx.fillStyle = glowB;
  ctx.fillRect(0, 0, W, H);

  // Subtle blueprint grid.
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
  ctx.lineWidth = 1;
  for (let x = 0; x <= W; x += 40) {
    ctx.beginPath();
    ctx.moveTo(x + 0.5, 0);
    ctx.lineTo(x + 0.5, H);
    ctx.stroke();
  }
  for (let y = 0; y <= H; y += 40) {
    ctx.beginPath();
    ctx.moveTo(0, y + 0.5);
    ctx.lineTo(W, y + 0.5);
    ctx.stroke();
  }

  // Decorative diagonal bands on the right edge.
  ctx.save();
  ctx.translate(850, -20);
  ctx.rotate(-0.42);
  ctx.fillStyle = 'rgba(34, 211, 238, 0.07)';
  ctx.fillRect(0, 0, 54, 900);
  ctx.fillStyle = 'rgba(251, 191, 36, 0.06)';
  ctx.fillRect(82, 0, 24, 900);
  ctx.restore();

  // Outer brand + decorative colour chips (left margin).
  ctx.fillStyle = 'rgba(226, 240, 248, 0.88)';
  ctx.font = `700 13px ${mono}`;
  ctx.fillText('ANTI-ASTRA MOSAIC', 42, 58);
  ctx.fillStyle = 'rgba(148, 178, 194, 0.72)';
  ctx.font = `500 10px ${mono}`;
  ctx.fillText('FIXTURE / 001', 42, 76);

  const marginChips = ['#fb7185', '#fbbf24', '#2dd4bf', '#818cf8'];
  for (let i = 0; i < marginChips.length; i++) {
    ctx.fillStyle = marginChips[i]!;
    roundedRect(ctx, 42, 122 + i * 30, i === 0 ? 74 : 52 + i * 6, 14, 4);
    ctx.fill();
  }
  ctx.fillStyle = 'rgba(148, 178, 194, 0.62)';
  ctx.font = `500 10px ${mono}`;
  ctx.fillText('RGB / 4 SWATCHES', 42, 266);

  // ---- Document card -------------------------------------------------------
  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.5)';
  ctx.shadowBlur = 34;
  ctx.shadowOffsetY = 16;
  ctx.fillStyle = '#f6f2e9';
  roundedRect(ctx, 150, 64, 660, 472, 22);
  ctx.fill();
  ctx.restore();

  ctx.save();
  roundedRect(ctx, 150, 64, 660, 472, 22);
  ctx.clip();
  const accent = ctx.createLinearGradient(0, 64, 0, 536);
  accent.addColorStop(0, '#0ea5b7');
  accent.addColorStop(1, '#0f766e');
  ctx.fillStyle = accent;
  ctx.fillRect(150, 64, 24, 472);
  ctx.restore();

  // Card header.
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#10242b';
  ctx.font = `700 26px ${sans}`;
  ctx.fillText(
    locale === 'zh-CN' ? '演示档案 / DEMO RECORD' : 'DEMO RECORD / 演示档案',
    200,
    124,
  );
  ctx.fillStyle = '#69747c';
  ctx.font = `500 12px ${mono}`;
  ctx.fillText('ANTI-ASTRA MOSAIC BUILT-IN FIXTURE · ALL DATA IS FICTIONAL', 200, 150);
  ctx.strokeStyle = 'rgba(16, 36, 43, 0.18)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(200, 166);
  ctx.lineTo(786, 166);
  ctx.stroke();

  // Mock sensitive text lines (the demo selection covers exactly this block).
  const lines: Array<[string, string]> = [
    ['NAME', locale === 'zh-CN' ? '林样例 (Lin Sample)' : 'Alex Sample'],
    ['ID NO.', 'NM-2026-0412-8821'],
    ['PHONE', '138-0000-0000'],
    ['EMAIL', 'demo@example.invalid'],
    ['ACCOUNT', '6222 0000 0000 0000'],
    ['OTP CODE', '493 817'],
  ];
  let baseline = 212;
  for (let i = 0; i < lines.length; i++) {
    const [label, value] = lines[i]!;
    ctx.fillStyle = '#c2413b';
    ctx.font = `700 11px ${mono}`;
    ctx.fillText(label, 204, baseline - 2);
    ctx.fillStyle = '#1a242c';
    if (i === 0 && locale === 'zh-CN') {
      ctx.font = `600 22px ${sans}`;
      ctx.fillText(value, 306, baseline);
    } else {
      ctx.font = `600 20px ${mono}`;
      ctx.fillText(value, 306, baseline);
    }
    baseline += 42;
  }

  // Colour-block strip inside the card, deliberately OUTSIDE the demo selection.
  ctx.fillStyle = '#7a858e';
  ctx.font = `700 10px ${mono}`;
  ctx.fillText('PALETTE / 色块', 672, 186);
  const paletteBlocks = ['#ef6f61', '#f2b84b', '#2fb8a6', '#5b7cfa'];
  for (let i = 0; i < paletteBlocks.length; i++) {
    ctx.fillStyle = paletteBlocks[i]!;
    roundedRect(ctx, 672, 198 + i * 58, 104, 46, 8);
    ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,0.34)';
    ctx.fillRect(682, 208 + i * 58, 26, 4);
  }

  // Footer.
  ctx.strokeStyle = 'rgba(16, 36, 43, 0.14)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(200, 464);
  ctx.lineTo(786, 464);
  ctx.stroke();
  ctx.fillStyle = '#737d85';
  ctx.font = `500 11px ${mono}`;
  ctx.fillText(
    'AUTO-GENERATED TEST IMAGE · REPLACE WITH YOUR OWN LOCAL FILE',
    200,
    492,
  );

  // Right margin decorative ring / dot pattern.
  ctx.strokeStyle = 'rgba(125, 211, 252, 0.34)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(902, 498, 36, 0, Math.PI * 2);
  ctx.stroke();
  ctx.fillStyle = 'rgba(251, 191, 36, 0.86)';
  ctx.beginPath();
  ctx.arc(902, 498, 9, 0, Math.PI * 2);
  ctx.fill();

  const imageData = ctx.getImageData(0, 0, W, H);
  return {
    image: { width: W, height: H, data: imageData.data },
    // Covers all six mock-text lines while leaving the colour blocks visible.
    suggestedRects: [{ x: 184, y: 186, width: 464, height: 256 }],
  };
}
