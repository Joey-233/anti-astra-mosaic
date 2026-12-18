/**
 * Clean-Room export helpers.
 *
 * SECURITY INVARIANT: every exported file and every clipboard image is drawn
 * from raw RGBA pixels onto a brand-new, detached `<canvas>` and encoded with
 * `toBlob`. No DOM canvas that ever held a decoded file, no filename metadata,
 * no EXIF / XMP / ICC / thumbnail / edit-history segments survive this path.
 */

import type { ImageDataLike } from '../core/types';

export type ExportFormat = 'png' | 'jpeg' | 'webp';

const MIME_TYPES: Record<ExportFormat, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
};

/**
 * Creates a fresh off-screen canvas filled ONLY from raw pixels.
 * The canvas is never appended to the DOM.
 */
export function renderCleanCanvas(image: ImageDataLike): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  canvas.height = image.height;
  const ctx = canvas.getContext('2d', { alpha: true });
  if (!ctx) {
    throw new Error('2D canvas context is unavailable.');
  }
  const clean = ctx.createImageData(image.width, image.height);
  clean.data.set(image.data.subarray(0, image.width * image.height * 4));
  // Pure pixel write: no source image, no transform, no filter, no text.
  ctx.putImageData(clean, 0, 0);
  return canvas;
}

function sanitizeQuality(format: ExportFormat, quality: number): number | undefined {
  if (format === 'png') return undefined;
  if (!Number.isFinite(quality)) return 0.92;
  return Math.max(0.1, Math.min(1, quality));
}

/** Encodes raw pixels through an off-screen canvas `toBlob`. */
export function encodeCleanImage(
  image: ImageDataLike,
  format: ExportFormat,
  quality = 0.92,
): Promise<Blob> {
  const mime = MIME_TYPES[format];
  const canvas = renderCleanCanvas(image);
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error('Clean canvas encoding failed.'));
          return;
        }
        if (format !== 'png' && blob.type !== mime) {
          reject(new Error(`This browser cannot encode ${format.toUpperCase()} via toBlob.`));
          return;
        }
        resolve(blob);
      },
      mime,
      sanitizeQuality(format, quality),
    );
  });
}

/**
 * Copies a clean PNG built from raw pixels to the system clipboard.
 * Throws if the async Clipboard API does not support image writes.
 */
export async function copyCleanImageToClipboard(image: ImageDataLike): Promise<void> {
  // Build the clean PNG blob first; the clipboard call only ever sees this
  // freshly encoded, metadata-free pixel output.
  const blob = await encodeCleanImage(image, 'png');
  const clipboard = navigator.clipboard as Clipboard | undefined;
  if (
    !clipboard ||
    typeof clipboard.write !== 'function' ||
    typeof ClipboardItem === 'undefined'
  ) {
    throw new Error('Clipboard image writing is unavailable in this browser.');
  }
  await clipboard.write([new ClipboardItem({ 'image/png': blob })]);
}

function timestamp(): string {
  const d = new Date();
  const pad = (n: number): string => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

export function cleanExportFilename(format: ExportFormat): string {
  const ext = format === 'jpeg' ? 'jpg' : format;
  return `anti-astra-mosaic-clean-${timestamp()}.${ext}`;
}

/**
 * Encodes via a fresh off-screen canvas and triggers a local download.
 * No network request is made; the blob URL is revoked right after the click.
 */
export async function downloadCleanImage(
  image: ImageDataLike,
  format: ExportFormat,
  quality = 0.92,
): Promise<{ filename: string; blob: Blob }> {
  const blob = await encodeCleanImage(image, format, quality);
  const filename = cleanExportFilename(format);
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // Give the browser a moment to start reading the blob before revoking.
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
  return { filename, blob };
}
