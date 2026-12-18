# Anti-Astra Mosaic Security & Threat Model

This document describes what Anti-Astra Mosaic defends against, how the defences are enforced in code, and what **cannot** be fixed by a pixel-level redaction algorithm alone.

## 1. Scope and assets

Anti-Astra Mosaic processes untrusted images **entirely inside the current browser tab**. Protected assets are:

- the original pixel values inside every selected region (and its safety-expanded border);
- the spatial arrangement of those pixels (edges, glyph shapes, layouts, faces, etc.);
- metadata associated with the original file (EXIF, XMP, embedded thumbnails, edit history);
- statistical side channels that could reveal properties of the secret, especially the original ink coverage of text.

The application makes **no network requests**, has **zero runtime dependencies**, and stores **no seed, image or redaction history** outside the tab's memory.

## 2. Architectural invariants

| Invariant | Enforcement |
| --- | --- |
| Surrogate synthesis cannot see the original image | `generateSurrogate(params: { width, height, palette, mode, rng })` in `src/core/surrogate.ts` has no pixel, mask or coordinate parameter. The compiler rejects extra properties such as `sourcePixels`; `tests/security.spec.ts` contains a compile-time negative test. |
| Palette extraction is position-blind | `extractQuantizedPalette` in `src/core/palette.ts` aggregates a 5-bit RGB histogram over `mask[i] === 1` pixels only. No `(x, y)` is stored or used. |
| Randomness is unpredictable and never re-seeded | `src/core/rng.ts` wraps `globalThis.crypto.getRandomValues`. There is no `Math.random()` fallback and no persisted seed. Missing WebCrypto fails loudly. Every pipeline run creates a fresh stream. |
| Mosaic only touches synthetic pixels | `applyMosaic(buffer, width, height, style, blockSize, rng)` runs on the surrogate buffer after palette extraction has finished. |
| Mask pixels are replaced 100% | `redactImage` writes `final` and `decoyOnly` only from the mosaicked/surrogate buffer when `mask[i] === 1`. There is no alpha feathering, no compositing and no sampling outside the mask. |
| Clean-room export | `src/ui/export.ts` draws raw RGBA pixels onto a brand-new detached `<canvas>` and encodes with `toBlob`. Exported blobs are not produced from the original file or the visible UI canvas. |

## 3. Defended attack surfaces

### 3.1 AI de-mosaicing, super-resolution and generative reconstruction

**Threat.** Pixelation, blur and crystal filters preserve local colour averages and grid structure. Super-resolution networks, diffusion models and multimodal reasoners such as GPT 6.3 Astra can invert these cues using strong priors over text, faces and documents, especially with small blocks or large text.

**Defence.**

- The original is never filtered. Original pixels in the masked region are destroyed and replaced.
- Only a quantised, perturbed **global palette** survives, plus a CSPRNG stream. The surrogate image has no structural relationship to the original layout. This is the *architectural zero-spatial-input* guarantee, not merely a stronger blur.
- A mosaic is applied to the synthetic surrogate. A perfect de-mosaicing model can at best recover the surrogate, which is what the **AI De-Mosaic X-Ray** view shows.
- Four surrogate families avoid trivially invertible priors: domain-warped multi-scale noise (`organic`), procedural non-semantic pseudo-glyphs (`decoy-text`), jittered Voronoi cells and high-entropy micro-cluster noise.

**Residual risk.** No pixel algorithm can make an output carry literally zero information about the region: its size, location and coarse palette are visible, and the output may still look "redacted". See §4.

### 3.2 Global histogram and palette side channels

**Threat.** An attacker who knows the original palette could compare colour histograms between "before" and "after" images to infer content or to estimate how much of a colour was present.

**Defence.**

- Palette extraction aggregates colours globally under the mask; spatial information is discarded before quantization.
- Privacy jitter perturbs palette weights by up to ±`weightJitter` (0–30%) and renormalises them.
- RGB channels receive independent jitter up to ±`colorJitter` (default ±6, clamped to 0–255), preventing exact colour matching and slightly changing luminance.
- K-Means++ initialisation and cluster selection consume the CSPRNG; no fixed seed is used.

**Residual risk.** The palette remains a deliberately coarse representation of the region's colour distribution. It reveals dominant colours by design. Jitter hides exact proportions, not the fact that (for example) a region is mostly white with dark ink. Do not rely on Anti-Astra Mosaic to hide the *type* of content, only its readable/spatial detail.

### 3.3 Anti-ink-ratio guard (text quantity side channel)

**Threat.** On white-paper/black-text documents, the fraction of dark pixels roughly tracks character count, stroke complexity and font weight. A mosaic preserves this fraction; an attacker can estimate how many characters or digits were hidden even without reading them, or use it to validate a reconstruction guess.

**Defence.** When enabled, `palette.ts` detects a dominant background (weight ≥ 0.45) with at least one high-contrast minority foreground cluster (foreground weight < 0.35 and luminance difference > 80) and resamples the total foreground mass into the `[0.18, 0.42]` safety interval. The draw uses an inner window of `[0.24, 0.36]` so that subsequent ±10% weight jitter and soft palette blending stay inside the safety band; a final guard clamp enforces `[0.18, 0.42]` even for larger jitter settings. The `decoy-text` mode then realises that palette mass as procedural pseudo-glyph ink, so the X-Ray layer's dark-pixel share reflects the resampled mass rather than the original ~5%.

**Residual risk.** The guard triggers only for sparse, high-contrast minority foreground scenarios. Images with mid-tone text, photographic backgrounds, very large foreground regions, multi-colour text, or foreground clusters outside the detection thresholds are not forced into the same band. The guard is designed for paper-like documents, not as a universal defence against all statistical inference.

### 3.4 Edge ghosting, alpha blending and boundary leakage

**Threat.** Many "mosaic" tools feather selection edges, draw a semi-transparent overlay, or sample a neighbourhood that crosses the selection boundary. This leaves original edge gradients, anti-aliased glyph rims or surrounding pixels mixed into the masked zone, from which an attacker can partially reconstruct shapes.

**Defence.**

- Selections become strictly binary masks (`0` or `1`).
- Rectangle selections are expanded by `safetyExpand` pixels on every side. Brush strokes are rasterised as capsule/disc unions with an added `safetyExpand` radius and a small conservative rasterisation allowance. Masks are clipped to the image.
- Mask pixels are written 100% from the mosaicked surrogate (final) or surrogate (X-Ray), with alpha fixed at 255. Unmasked pixels remain byte-identical to the source.
- The surrogate itself is generated from `{ width, height, palette, mode, rng }`; no source boundary pixels can enter it.

**Residual risk.** `safetyExpand` is finite. Anti-aliased glyph edges, drop shadows, JPEG ringing or glyphs extending outside the drawn selection can survive *outside* the mask if the operator selects too tightly. Increase safety expansion and visually inspect the split view.

### 3.5 Metadata, thumbnails and edit-history leakage

**Threat.** A redacted-looking image may still carry EXIF GPS/camera data, XMP edit history, embedded thumbnails of the original, ICC profiles or original filenames.

**Defence.**

- PNG / JPEG / WebP exports and clipboard copies are built from raw RGBA pixels on a freshly created off-screen `<canvas>` and encoded via `toBlob`. No metadata from the decoded file is copied.
- Export filenames are generated locally as `anti-astra-mosaic-clean-YYYYMMDD-HHMMSS.ext`; original filenames are never used.
- The decoded source is held only as raw RGBA pixels in tab memory and is not stored or uploaded.

**Residual risk.** Browser extensions, OS clipboard history/sync, screenshot tools, download managers, or the receiving platform may attach their own metadata after export. WebP/JPEG encoders are provided by the browser; confirm your browser supports the selected format. Copying an image puts it in the system clipboard where other applications may read it.

### 3.6 Non-cryptographic randomness and seed reuse

**Threat.** Predictable PRNGs (for example `Math.random()`) or fixed seeds allow an attacker to regenerate the surrogate or infer palette choices.

**Defence.** All core/UI randomness for palette, surrogate, mosaic and region generation comes from `crypto.getRandomValues` through `createCryptoRng()`. There is no fixed seed, no persisted seed and no fallback. If WebCrypto is unavailable, the pipeline throws instead of degrading. Rerunning a redaction or "Regenerate Decoys" creates a fresh CSPRNG stream.

**Residual risk.** Security depends on the platform's WebCrypto implementation and the integrity of the browser/OS. A compromised device, malicious extension, debugger or modified source tree is outside this threat model. The generated output is not deterministic, so reproducible test vectors must not be expected.

## 4. Threats NOT solved by pixel processing alone

Anti-Astra Mosaic is deliberately honest about context side channels. The following are **not** prevented by the pixel algorithm:

1. **Selection geometry leaks layout.** A rectangle's width, height, aspect ratio and position can reveal that "a line of text", "an ID card number" or "a face" was here, roughly how long it was, and where it sat. A tightly drawn box around a short string is itself a hint. Brush selections leak the silhouette of what was painted over.
2. **Unmasked surrounding context.** Headings, labels ("ID No.", "Phone"), nearby unredacted words, document templates, page numbers, fonts, barcode patterns, reflections in glasses, or a name in another field can identify the secret. Redacting the value `138-0000-0000` while leaving "Phone" and a final unredacted digit is not anonymisation.
3. **Operator omissions and hand slips.** A missed anti-aliased edge, a descender outside the box, a shadow, a duplicated watermark, or another copy of the same secret elsewhere in the image (or in a second uploaded image) remains readable. Anti-Astra Mosaic cannot know what should be secret.
4. **Cross-image / multi-publication correlation.** Publishing two redactions of the same document or person with different fields, pixelation parameters, crops or timestamps can reveal what each individual output hides. Bounding-box positions and remaining layout are often enough to re-link records.
5. **Palette and colour semantics.** The palette after jitter still reflects whether the region was mostly white paper, a skin-tone portrait, a green outdoor scene or a dark screen. The surrogate is synthetic, but the surrounding image and selection shape may make the redaction obvious.
6. **Output authenticity and plausibility.** Pseudo-glyphs are intentionally non-semantic, but a human or multimodal model may still infer from context that the region contained text. Image forensics can detect synthetic replacement regions; Anti-Astra Mosaic is a redaction tool, not a deniability or provenance-forgery tool.
7. **Client environment.** Malicious browser extensions, compromised CSPRNG, injected scripts, shoulder-surfing, unencrypted clipboard syncing, remote-management software, memory forensics, screenshots of the X-Ray/split preview, or an attacker with local device access can bypass every in-tab protection. The security boundary is the browser tab and device.
8. **Unredacted originals elsewhere.** Cloud backups, file version history, thumbnails in the source folder, recent-files lists, messaging-app copies, print spoolers and caches may retain the original file. Redacting an exported copy does not erase the source.
9. **Timing / resource side channels.** The engine is not written as constant-time code; local timing or memory observation is outside the model.

## 5. Operational security guidance

- **Select every sensitive region explicitly** and add a safety margin: `safetyExpand` 4 px is a default, but 8–16 px is safer for anti-aliased text, serif fonts, print scans and shadows. Use the X-Ray and split views to inspect edges.
- **Redact complete identifiers, not just values.** If "ID:", "Name:", a photo, a QR code or a document number can identify a person, cover all of them. Redact context that makes the remaining fragment identifying.
- **Use the brush for irregular shapes** such as logos, handwriting, faces, signatures and text that overflows a rectangle.
- **Do not publish the X-Ray layer.** It is a local preview of the decoy. Only export `Final Mosaic` output. A screenshot of the X-Ray view is still a synthetic image, but it may still invite confusion or reveal selection geometry.
- **Prefer lossless PNG for final archival redaction.** JPEG/WebP are available and clean, but lossy recompression can add artifacts around redacted regions and make the manipulation visible.
- **Use one consistent workflow per document** and clear the system clipboard after copying clean images. Close the tab to release in-memory pixels; avoid installing untrusted browser extensions.
- **Do not upload the original elsewhere.** Anti-Astra Mosaic never uploads, but saving, syncing or sending the original through other tools may leak it. For high-risk material, redact before sharing and keep the original offline.
- **Combine with document-level redaction** (flattening, removing hidden layers/comments, re-exporting) and legal/operational review. Pixel redaction cannot fix metadata or secrets in other documents.
- **Be conservative about the anti-ink guard:** enable it for text documents, inspect its audit status, and remember it only covers sparse high-contrast foreground cases.

## 6. Verification mapping

| Claim | Automated check in `tests/security.spec.ts` |
| --- | --- |
| `generateSurrogate` is palette-only and accepts no source pixels | Group 1: compile-time excess-property rejection, single-arg arity, valid output from palette only, consecutive CSPRNG outputs differ for all modes |
| Output is structure-independent of same-palette secrets | Group 2: left/right split vs checkerboard, correlation magnitude < 0.15 |
| Hard overwrite, safety expansion, zero edge residue | Group 3: red/green markers across selection + `safetyExpand`, outside-pixel byte equality, zero low-chroma bleed, marker-correlation < 0.15 |
| Anti-ink guard rebalances sparse ink mass | Group 4: ~5% black on white → `inkGuardTriggered`, X-Ray dark ratio in 15%–45%, guard-off preserves sparse ratio, palette weights in `[0.18, 0.42]` |
| Robustness across modes/styles/selections | Group 5: 4 × 3 × 2 matrix with out-of-bounds clipping, alpha 255, finite palettes, empty/degenerate cases, input non-mutation |

Manual checks recommended before release: inspect exported files with an EXIF tool for absence of metadata, test clipboard paste of an exported clean image, verify the split-view divider, and run a real white-paper/black-text document with the anti-ink guard on and off.

## 7. Reporting a security issue

Please report vulnerabilities privately to the project maintainers (for example via a private issue or security advisory) rather than posting exploit details publicly. Include the affected version, browser/Node version, concrete steps to reproduce, and whether the issue is in the core engine, UI, export path or toolchain. Contributions that tighten the threat model, tests or documentation are welcome under the MIT License.

## 8. License

Anti-Astra Mosaic is released under the MIT License (2026 Anti-Astra Mosaic Contributors). See [LICENSE](./LICENSE).
