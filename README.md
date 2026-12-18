# Anti-Astra Mosaic

[![MIT License](https://img.shields.io/badge/License-MIT-22d3ee.svg)](./LICENSE)
[![CI](https://github.com/Joey-233/anti-astra-mosaic/actions/workflows/ci.yml/badge.svg)](https://github.com/Joey-233/anti-astra-mosaic/actions/workflows/ci.yml)
[![Zero Dependencies](https://img.shields.io/badge/Runtime%20Dependencies-0-10b981.svg)](#quick-start)
[![Live Studio](https://img.shields.io/badge/Live%20Studio-GitHub%20Pages-0ea5e9.svg)](https://joey-233.github.io/anti-astra-mosaic/)

**Anti-GPT-6.3-Astra Next-Gen Irreversible Mosaic Studio** — an MIT-licensed, 100% local, zero-runtime-dependency image redaction engine that destroys sensitive pixels via global-palette decoy synthesis before mosaicking.

**[Try Live Online (100% Local in Your Browser)](https://joey-233.github.io/anti-astra-mosaic/)** · [中文说明](./README.zh-CN.md) · [Threat model](./SECURITY.md) · [MIT License](./LICENSE)

![Anti-Astra Mosaic Studio Preview](./docs/preview.png)

---

## Why traditional mosaics fail

Classic pixelation, Gaussian blur and "crystal" filters are **invertible with the right prior**. A pixelated region still contains a compressed, deterministic function of the original pixels: every mosaic cell preserves the local average colour, and the grid boundaries leak edge positions. Super-resolution models, diffusion priors and multimodal reasoning systems such as **GPT 6.3 Astra** can combine those weak signals with typography, face geometry and document-layout knowledge to reconstruct readable text or recognisable faces from a "redacted" image. Adding more blur only reduces the signal-to-noise ratio; it does not remove the original information.

Anti-Astra Mosaic takes a different route: it **never applies a mosaic to the original image**. It destroys the original pixels first and replaces them with a synthetic image generated from a privatised global palette and a CSPRNG. A mosaic is then applied to that synthetic image, and the result is written over the selection with a 100% hard overwrite.

## How it works — three-step principle

```mermaid
flowchart LR
  S["Secret region + safetyExpand"] --> M["1 · Binary local mask<br/>0 / 1 only, no feathering"]
  M --> P["2 · Global palette only<br/>5-bit colour histogram → K-Means++<br/>ink-ratio guard · weight & RGB jitter"]
  P --> G["3 · generateSurrogate()<br/>{ width, height, palette, mode, rng }<br/>NO original pixels · NO coordinates"]
  G --> O["Surrogate (X-Ray layer)"]
  O --> F["Mosaic on surrogate only<br/>pixelate / triple-box blur / crystal"]
  F --> H["4 · Hard overwrite mask==1<br/>alpha 255 · zero residue"]
  S -. "pixels read once, colours only" .-> P
```

ASCII view:

```
 original + selection
        │
        ▼
 ┌─────────────────────┐   colours only (x,y discarded)
 │ masked pixel colours│──────────────────────────┐
 └─────────────────────┘                          ▼
                                        ┌──────────────────────────┐
                                        │ global palette + jitter  │
                                        │ + anti-ink guard         │
                                        └────────────┬─────────────┘
                                                     │ palette, size, mode, CSPRNG
                                                     ▼
   ┌──────────────────────┐   mosaic only   ┌──────────────────────────┐
   │ Final export image   │◀────────────────│ generateSurrogate(...)   │
   │ (100% hard overwrite)│                 │ X-Ray decoy layer        │
   └──────────────────────┘                 └──────────────────────────┘
```

1. **Selections become binary masks.** `rect` selections are expanded by `safetyExpand` pixels; `brush` strokes become capsule unions with an added `safetyExpand` radius. Masks contain only `0` and `1`, are clipped to the image, and never feather alpha.
2. **Only a privatised global palette survives.** A 5-bit-per-channel colour histogram aggregates the masked pixels without recording coordinates. K-Means++ (or Median Cut in core) quantises it to `K` dominant colours. An optional anti-ink-ratio guard resamples sparse high-contrast foreground into an uninformative mass band, then palette weights and RGB channels receive CSPRNG jitter.
3. **A synthetic surrogate is generated and mosaicked.** `generateSurrogate` has a deliberately narrow typed signature: `{ width, height, palette, mode, rng }`. It literally cannot see source pixels, masks or spatial features. Four modes are available: `organic`, `decoy-text`, `voronoi`, `entropy`. A mosaic style (`pixelate`, triple box blur approximating Gaussian, or crystal facets) is applied to the surrogate, and mask pixels are hard-overwritten with the result.

The **AI De-Mosaic X-Ray** view shows the pre-mosaic surrogate: it is what an attacker would see if an AI somehow removed the mosaic perfectly. Because the surrogate was never derived from the original layout, the attacker lands on a fabricated image instead of the secret.

## Feature highlights

- **Four surrogate engines** — natural domain-warped colour fields, non-semantic pseudo-glyph "decoy text" that poisons OCR and multimodal text priors, Voronoi cells, and high-entropy micro-clustered texture.
- **Three mosaic styles** — block-average pixelation, triple separable box blur (Gaussian approximation), and triangular crystal-lattice mosaic. All operate on the surrogate, never the source.
- **Anti-side-channel palette** — K-Means++ global quantisation, configurable weight privacy jitter (0–30%), automatic ±6 RGB jitter, and the anti-ink-ratio guard for white-paper/black-text style images.
- **100% hard overwrite** — binary masks plus automatic safety expansion for rectangles and brushes; no alpha blending and no sampling of unredacted boundary pixels.
- **Studio UI** — dark workspace with rectangle/brush selections, pan/zoom, undo/redo, selection chips, final / X-Ray / before-after split views, and a live bilingual (中文 / EN) security audit card.
- **Built-in sample fixture** — one click draws a fictional document with mock private text and colour blocks locally with Canvas 2D, so you can evaluate the tool without sourcing an image.
- **Clean-Room export** — Copy Clean Image, PNG, JPEG and WebP (with quality control) are all redrawn from raw RGBA pixels on a fresh detached `<canvas>` via `toBlob`. EXIF, XMP, embedded thumbnails, ICC/edit history and filenames never enter the exported blob.
- **Local by construction** — no upload, no telemetry, no external fonts, images or scripts, no network calls, no runtime dependencies (`dependencies` is empty). Every run uses a fresh `crypto.getRandomValues` stream and no seed is stored.

## Quick start

Requirements: Node.js 20+ and npm. The only packages are the pre-configured dev dependencies `typescript`, `vite` and `vitest`.

```bash
npm install        # only dev tooling; zero runtime dependencies
npm run dev        # local Vite dev server (browser UI)
npm run build      # tsc --noEmit && vite build → dist/
npm run preview    # preview the production build locally
npx tsc --noEmit   # strict type check
npx vitest run     # security + robustness test suite
```

The production build uses relative asset paths (`base: './'`), so `dist/` can be served from any static host or an air-gapped local static server.

### Offline / sandboxed toolchains

Vite and Vitest normally launch optional helper processes (esbuild's native service, and `net use` on Windows for mapped-drive probing). For restricted or air-gapped sandboxes that block child processes, `scripts/offline-toolchain-preload.cjs` can be opted into via `NODE_OPTIONS="--require=./scripts/offline-toolchain-preload.cjs"`: it probes whether piped child processes work, and only in restricted environments does it route the small esbuild surface Vite needs to the already-installed `typescript` compiler and answer the `net use` probe locally. Vite's config also keeps `esbuild: false` with `optimizeDeps.noDiscovery: true` and a TypeScript-only transform plugin, so builds contain no hidden native minifier dependency and add zero runtime packages.

## Using the studio

1. Load an image by clicking **Open Image / Choose Image**, dragging a file onto the window, or pressing `Ctrl+V` to paste a screenshot. Everything is decoded in the current tab.
2. Pick **Rect** (`R`) or **Brush** (`B`), drag over every sensitive area, and keep an eye on the amber dashed safety-expansion contour (preview only; never exported). Use **Pan** (`H` or hold `Space + drag`) and the mouse wheel to navigate.
3. Choose a surrogate mode and mosaic style, then tune block size, palette K, weight jitter, safety expand and the anti-ink guard. Use **Regenerate Decoys** to rerun with a fresh CSPRNG stream.
4. Inspect the result in **Final Mosaic**, **AI De-Mosaic X-Ray** and **Before-After Split** (drag the centre handle). Only the final mosaic is ever exported.
5. Export a clean PNG/JPEG/WebP or copy a clean PNG to the clipboard. JPEG/WebP quality is adjustable.

Keyboard: `R` rect, `B` brush, `H` pan, `Ctrl+Z` undo, `Ctrl+Shift+Z` / `Ctrl+Y` redo, `Delete`/`Backspace` delete selected region, `Esc` clear selection highlight, `Space + drag` temporary pan.

> Redaction is not a substitute for careful operational security. Read [SECURITY.md](./SECURITY.md) for what pixel processing can and cannot defend against.

## Project layout

```
anti-astra-mosaic/
├── index.html                  # App entry, title and inline favicon
├── vite.config.ts              # Vite + Vitest config, zero runtime deps
├── tsconfig.json               # strict TypeScript, ES2022 + DOM
├── src/
│   ├── core/                   # Pure TypeScript engine (no DOM)
│   │   ├── types.ts            # Selections, config, audit & pipeline types
│   │   ├── rng.ts              # WebCrypto CSPRNG wrapper
│   │   ├── palette.ts          # Position-blind global palette + jitters + ink guard
│   │   ├── surrogate.ts        # 4 spatial-info-free surrogate generators
│   │   ├── mosaic.ts           # pixelate / blur / crystal on surrogate only
│   │   └── pipeline.ts         # Selection masks, hard overwrite, audit reports
│   ├── ui/
│   │   ├── app.ts              # Shell, state, controls, audit, export actions
│   │   ├── canvasStage.ts      # Canvas view transform, overlays, pointer tools
│   │   ├── export.ts           # Clean-Room canvas toBlob export & clipboard
│   │   ├── sample.ts           # Built-in Canvas 2D demo fixture
│   │   ├── i18n.ts             # zh-CN / en dictionary and helpers
│   │   └── styles.css          # Dark studio theme
│   └── main.ts                 # Mount point
├── tests/security.spec.ts      # 5 mandatory security groups + robustness
├── scripts/offline-toolchain-preload.cjs
├── SECURITY.md                 # Formal threat model & residual risks
├── README.md / README.zh-CN.md
└── LICENSE                     # MIT (2026 Joey-233 & Anti-Astra Mosaic Contributors)
```

## Testing & verification

`tests/security.spec.ts` verifies:

1. **Architectural zero-leakage** — `generateSurrogate` takes a single params object with no source-pixel property (compile-time negative test), works with dimensions + palette only, and consecutive CSPRNG runs differ for every mode.
2. **Same-palette secrets are indistinguishable** — a left/right split image and a checkerboard with identical 50/50 colour counts pass through the full pipeline; output structure correlations with both secrets stay below `0.15`.
3. **Hard-overwrite / zero residue** — red/green marker checkerboards across a region and its `safetyExpand` are fully overwritten, no gray edge/alpha blending appears, marker-position correlation is near zero, and every outside pixel stays byte-identical.
4. **Anti-ink-ratio guard** — a white-paper/black-ink image with ~5% ink reports `inkGuardTriggered: true`, and its X-Ray surrogate's dark-pixel share moves into the 15%–45% safe region; disabling the guard preserves the sparse share.
5. **Combination matrix** — 4 modes × 3 styles × rect/brush (including out-of-bounds edge clipping) with alpha-255, finite palette and unchanged-outside invariants, plus degenerate/empty selections and input-immutability checks.

## Contributing

Contributions are welcome under the MIT License:

1. Open an issue or discussion describing the threat, bug or feature.
2. Fork, create a topic branch, and keep changes focused.
3. Respect the red lines: no runtime dependencies, no `Math.random()` or persisted seeds in core/UI, no original pixels or spatial features passed into `generateSurrogate`, and no alpha feathering in mask writes.
4. Add or update tests in `tests/security.spec.ts` and run `npx tsc --noEmit`, `npx vitest run`, and `npm run build`.
5. Open a pull request with a concise threat/impact summary.

By contributing you agree that your contributions are licensed under the MIT License.
