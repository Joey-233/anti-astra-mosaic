/**
 * Anti-Astra Mosaic application shell: local image intake, selection history,
 * pipeline scheduling, control panel, live security audit, bilingual UI and
 * clean-room export actions. No network access is used anywhere.
 */

import {
  DEFAULT_REDACT_CONFIG,
  createCryptoRng,
  redactImage,
  type ImageDataLike,
  type MosaicStyle,
  type PipelineResult,
  type RectSelection,
  type RedactConfig,
  type SelectionRegion,
  type SurrogateMode,
} from '../core/index';
import {
  CanvasStage,
  type NewSelectionRegion,
  type StageTool,
  type ViewMode,
} from './canvasStage';
import {
  copyCleanImageToClipboard,
  downloadCleanImage,
  type ExportFormat,
} from './export';
import {
  detectLocale,
  formatMessage,
  translate,
  type Locale,
  type MessageKey,
} from './i18n';
import { createSampleImage } from './sample';

interface SelectionSnapshot {
  selections: SelectionRegion[];
  selectedId: string | null;
}

interface AppState {
  locale: Locale;
  image: ImageDataLike | null;
  selections: SelectionRegion[];
  selectedId: string | null;
  config: RedactConfig;
  result: PipelineResult | null;
  viewMode: ViewMode;
  tool: StageTool;
  brushRadius: number;
  quality: number;
  undoStack: SelectionSnapshot[];
  redoStack: SelectionSnapshot[];
  nextRegionNumber: number;
  pendingFrame: number | null;
  pipelineDirty: boolean;
  dragDepth: number;
  exporting: boolean;
}

const SURROGATE_MODES: Array<{
  value: SurrogateMode;
  label: MessageKey;
  desc: MessageKey;
}> = [
  { value: 'organic', label: 'modeOrganic', desc: 'modeOrganicDesc' },
  { value: 'decoy-text', label: 'modeDecoyText', desc: 'modeDecoyTextDesc' },
  { value: 'voronoi', label: 'modeVoronoi', desc: 'modeVoronoiDesc' },
  { value: 'entropy', label: 'modeEntropy', desc: 'modeEntropyDesc' },
];

const MOSAIC_STYLES: Array<{
  value: MosaicStyle;
  label: MessageKey;
  title: MessageKey;
}> = [
  { value: 'pixelate', label: 'stylePixelate', title: 'stylePixelateTitle' },
  { value: 'blur', label: 'styleBlur', title: 'styleBlurTitle' },
  { value: 'crystal', label: 'styleCrystal', title: 'styleCrystalTitle' },
];

const CHIP_COLORS = ['#22d3ee', '#fbbf24', '#a78bfa', '#34d399', '#fb7185', '#60a5fa'];

const ICONS = {
  rect: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="6" width="16" height="12" rx="1.5"/><path d="M4 10h4M16 14h4"/></svg>',
  brush: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 4c-5 1.5-8.5 5-10.5 9.5l1 1C15 12.5 18.5 9 20 4Z"/><path d="M9.5 14.5c-1.6.2-2.8 1-3.4 2.4-.4 1-1.1 1.8-2.1 2.3 3.2.8 7.3.3 8.9-2.3.5-.8.3-1.8-.4-2.4-.8-.7-2-.5-3 0Z"/></svg>',
  pan: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v18M3 12h18"/><path d="m9 6 3-3 3 3M9 18l3 3 3-3M6 9l-3 3 3 3M18 9l3 3-3 3"/></svg>',
  open: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7.5A2.5 2.5 0 0 1 6.5 5H9l2 2.5h6.5A2.5 2.5 0 0 1 20 10v6.5a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 16.5Z"/></svg>',
  undo: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 7 4 12l5 5"/><path d="M4 12h10a6 6 0 0 1 0 12"/></svg>',
  redo: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m15 7 5 5-5 5"/><path d="M20 12H10a6 6 0 0 0 0 12"/></svg>',
  fit: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 4H4v4M16 4h4v4M8 20H4v-4M16 20h4v-4"/><rect x="8" y="8" width="8" height="8" rx="1"/></svg>',
  sample: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8Z"/><path d="m18.5 15 .8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8Z"/></svg>',
  copy: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="10" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/></svg>',
  refresh: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 0 0-14.5-4M4 5v4h4"/><path d="M4 13a8 8 0 0 0 14.5 4M20 19v-4h-4"/></svg>',
  trash: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5"/></svg>',
  lock: '<svg class="icon icon-sm" viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="10" width="14" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>',
  shield: '<svg class="icon icon-lg" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 4.5 6v5.5c0 4.5 3 7.8 7.5 9.5 4.5-1.7 7.5-5 7.5-9.5V6Z"/><path d="m8.7 12 2.3 2.3 4.4-4.6"/></svg>',
  upload: '<svg class="icon icon-xl" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V4M7 9l5-5 5 5"/><path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/></svg>',
  drop: '<svg class="icon icon-xl" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12M7 10l5 5 5-5"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>',
  logo: `<svg class="logo-svg" viewBox="0 0 36 36" aria-hidden="true">
    <rect x="2" y="2" width="14" height="14" rx="3" fill="#22d3ee"/>
    <rect x="20" y="2" width="14" height="14" rx="3" fill="#0e7490"/>
    <rect x="2" y="20" width="14" height="14" rx="3" fill="#fbbf24"/>
    <rect x="20" y="20" width="14" height="14" rx="3" fill="#164e63"/>
    <rect x="22" y="22" width="4" height="4" rx="1" fill="#67e8f9"/>
    <rect x="28" y="28" width="4" height="4" rx="1" fill="#fde68a"/>
    <path d="M9 9h4v4H9zM25 9h4v4h-4zM9 27h4v4H9z" fill="#0a1119" opacity=".72"/>
  </svg>`,
} as const;

function cloneSelection(region: SelectionRegion): SelectionRegion {
  if (region.kind === 'rect') return { ...region };
  return { ...region, points: region.points.map((p) => ({ x: p.x, y: p.y })) };
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

export class AntiAstraMosaicApp {
  private readonly root: HTMLElement;
  private readonly state: AppState;
  private readonly stage: CanvasStage;
  private readonly els: Record<string, HTMLElement>;
  private toastTimer: number | null = null;

  constructor(root: HTMLElement) {
    this.root = root;
    const initialLocale = detectLocale();
    this.state = {
      locale: initialLocale,
      image: null,
      selections: [],
      selectedId: null,
      config: { ...DEFAULT_REDACT_CONFIG },
      result: null,
      viewMode: 'final',
      tool: 'rect',
      brushRadius: 18,
      quality: 0.92,
      undoStack: [],
      redoStack: [],
      nextRegionNumber: 1,
      pendingFrame: null,
      pipelineDirty: false,
      dragDepth: 0,
      exporting: false,
    };

    this.root.innerHTML = this.buildTemplate(initialLocale, this.state.config);
    this.els = this.collectElements();

    const canvas = this.byId<HTMLCanvasElement>('stageCanvas');
    const splitUi = this.byId<HTMLElement>('splitUi');
    const splitDivider = this.byId<HTMLElement>('splitDivider');
    this.stage = new CanvasStage({
      canvas,
      splitUi,
      splitDivider,
      onAddRegion: (region) => this.handleAddRegion(region),
      onSelectRegion: (id) => this.selectRegion(id),
      onZoomChange: () => this.handleZoomChange(),
    });

    this.bindEvents();
    this.applyLocale();
    this.stage.setConfigView(this.state.config.safetyExpand, this.state.brushRadius);
    this.syncControlsFromState();
    this.updateRegionsUI();
    this.updateStatus();
    this.updateAudit();
    this.updateExportState();
  }

  // ---- DOM helpers ---------------------------------------------------------

  private buildTemplate(locale: Locale, config: RedactConfig): string {
    const t = (key: MessageKey): string => translate(locale, key);
    const modeButtons = SURROGATE_MODES.map((m) => {
      const active = m.value === config.surrogateMode;
      return `<button type="button" class="mode-btn${active ? ' active' : ''}" data-mode="${m.value}" aria-pressed="${active}">
        <span class="mode-swatch mode-swatch-${m.value}" aria-hidden="true"></span>
        <span class="mode-copy">
          <span class="mode-name" data-i18n="${m.label}">${t(m.label)}</span>
          <span class="mode-desc" data-i18n="${m.desc}">${t(m.desc)}</span>
        </span>
      </button>`;
    }).join('');
    const styleButtons = MOSAIC_STYLES.map((s) => {
      const active = s.value === config.mosaicStyle;
      return `<button type="button" class="style-btn${active ? ' active' : ''}" data-style="${s.value}" data-i18n-title="${s.title}" title="${t(s.title)}" aria-pressed="${active}">
        <span class="style-glyph style-glyph-${s.value}" aria-hidden="true"></span>
        <span data-i18n="${s.label}">${t(s.label)}</span>
      </button>`;
    }).join('');

    const pct = (v: number): string => `${Math.round(v * 100)}%`;

    return `
<div class="app-shell">
  <header class="topbar">
    <div class="brand">
      <div class="logo" aria-hidden="true">${ICONS.logo}</div>
      <div class="brand-text">
        <h1>Anti-Astra Mosaic</h1>
        <p data-i18n="appTagline">${t('appTagline')}</p>
      </div>
    </div>
    <div class="privacy-badge" data-i18n-title="privacyBadgeTitle" title="${t('privacyBadgeTitle')}">
      ${ICONS.lock}<span data-i18n="privacyBadge">${t('privacyBadge')}</span>
    </div>
    <nav class="view-switch" role="tablist" aria-label="Canvas view">
      <button type="button" class="view-btn active" data-view="final" role="tab" aria-selected="true" data-i18n-title="viewFinalTitle" title="${t('viewFinalTitle')}">
        <span class="view-dot"></span><span data-i18n="viewFinal">${t('viewFinal')}</span>
      </button>
      <button type="button" class="view-btn" data-view="xray" role="tab" aria-selected="false" data-i18n-title="viewXrayTitle" title="${t('viewXrayTitle')}">
        <span class="view-dot"></span><span data-i18n="viewXray">${t('viewXray')}</span>
      </button>
      <button type="button" class="view-btn" data-view="split" role="tab" aria-selected="false" data-i18n-title="viewSplitTitle" title="${t('viewSplitTitle')}">
        <span class="view-dot"></span><span data-i18n="viewSplit">${t('viewSplit')}</span>
      </button>
    </nav>
    <div class="topbar-actions">
      <div class="lang-switch" role="group" data-i18n-title="langLabel" aria-label="${t('langLabel')}">
        <button type="button" class="lang-btn${locale === 'zh-CN' ? ' active' : ''}" data-locale="zh-CN" aria-pressed="${locale === 'zh-CN'}">中文</button>
        <button type="button" class="lang-btn${locale === 'en' ? ' active' : ''}" data-locale="en" aria-pressed="${locale === 'en'}">EN</button>
      </div>
      <button type="button" class="btn btn-sample" id="sampleBtn" data-i18n-title="sampleTitle" title="${t('sampleTitle')}">
        ${ICONS.sample}<span data-i18n="sampleButton">${t('sampleButton')}</span>
      </button>
    </div>
  </header>

  <main class="workspace">
    <section class="canvas-column">
      <div class="toolbar" role="toolbar" aria-label="Canvas tools">
        <div class="tool-group">
          <button type="button" class="tool-btn active" id="toolRect" data-tool="rect" data-i18n-title="toolRectTitle" title="${t('toolRectTitle')}" aria-pressed="true">
            ${ICONS.rect}<span data-i18n="toolRect">${t('toolRect')}</span><kbd>R</kbd>
          </button>
          <button type="button" class="tool-btn" id="toolBrush" data-tool="brush" data-i18n-title="toolBrushTitle" title="${t('toolBrushTitle')}" aria-pressed="false">
            ${ICONS.brush}<span data-i18n="toolBrush">${t('toolBrush')}</span><kbd>B</kbd>
          </button>
          <button type="button" class="tool-btn" id="toolPan" data-tool="pan" data-i18n-title="toolPanTitle" title="${t('toolPanTitle')}" aria-pressed="false">
            ${ICONS.pan}<span data-i18n="toolPan">${t('toolPan')}</span><kbd>H</kbd>
          </button>
        </div>
        <div class="toolbar-divider"></div>
        <label class="brush-control" for="brushSize">
          <span data-i18n="brushSize">${t('brushSize')}</span>
          <input id="brushSize" class="range range-compact" type="range" min="4" max="64" step="1" value="${this.state.brushRadius}">
          <output id="brushSizeOut">${Math.round(this.state.brushRadius)} ${t('unitPx')}</output>
        </label>
        <div class="toolbar-divider"></div>
        <div class="tool-group">
          <button type="button" class="tool-btn" id="openBtn" data-i18n-title="openImageTitle" title="${t('openImageTitle')}">
            ${ICONS.open}<span data-i18n="openImage">${t('openImage')}</span>
          </button>
          <button type="button" class="tool-btn" id="undoBtn" data-i18n-title="undoTitle" title="${t('undoTitle')}" disabled>
            ${ICONS.undo}<span data-i18n="undo">${t('undo')}</span>
          </button>
          <button type="button" class="tool-btn" id="redoBtn" data-i18n-title="redoTitle" title="${t('redoTitle')}" disabled>
            ${ICONS.redo}<span data-i18n="redo">${t('redo')}</span>
          </button>
        </div>
        <div class="toolbar-spacer"></div>
        <div class="tool-group zoom-group">
          <button type="button" class="icon-btn" id="zoomOutBtn" data-i18n-title="zoomOut" title="${t('zoomOut')}" aria-label="${t('zoomOut')}">−</button>
          <span class="zoom-label" id="zoomLabel">100%</span>
          <button type="button" class="icon-btn" id="zoomInBtn" data-i18n-title="zoomIn" title="${t('zoomIn')}" aria-label="${t('zoomIn')}">+</button>
          <button type="button" class="tool-btn" id="fitBtn" data-i18n-title="fitTitle" title="${t('fitTitle')}">
            ${ICONS.fit}<span data-i18n="fit">${t('fit')}</span>
          </button>
        </div>
      </div>

      <div class="stage-wrap" id="stageWrap">
        <canvas id="stageCanvas" class="stage-canvas" aria-label="Anti-Astra Mosaic redaction canvas"></canvas>
        <div class="empty-state" id="emptyState">
          <div class="empty-icon">${ICONS.upload}</div>
          <h2 data-i18n="emptyTitle">${t('emptyTitle')}</h2>
          <p data-i18n="emptyDesc">${t('emptyDesc')}</p>
          <button type="button" class="btn btn-primary btn-lg" id="emptyChooseBtn" data-i18n="emptyChoose">${t('emptyChoose')}</button>
          <div class="empty-hint" data-i18n="emptyHint">${t('emptyHint')}</div>
        </div>
        <div class="drop-overlay" id="dropOverlay" aria-hidden="true">
          <div class="drop-card">${ICONS.drop}<span data-i18n="stageDropHint">${t('stageDropHint')}</span></div>
        </div>
        <div class="split-ui" id="splitUi" hidden>
          <div class="split-label split-before" data-i18n="stageSplitBefore">${t('stageSplitBefore')}</div>
          <div class="split-label split-after" data-i18n="stageSplitAfter">${t('stageSplitAfter')}</div>
          <div class="split-note" data-i18n="stageSplitPreview">${t('stageSplitPreview')}</div>
          <div class="split-divider" id="splitDivider" role="separator" aria-orientation="vertical" aria-label="Before / after divider">
            <div class="split-knob" aria-hidden="true"><span>‹</span><span>›</span></div>
          </div>
        </div>
        <div class="stage-status" id="stageStatus">
          <span class="status-chip" id="statusDims" hidden></span>
          <span class="status-chip" id="statusZoom" hidden></span>
          <span class="status-chip status-local"><span class="status-dot"></span><span data-i18n="privacyBadge">${t('privacyBadge')}</span></span>
        </div>
        <div class="stage-hint" id="stageHint" hidden>
          <span data-i18n="stagePanHint">${t('stagePanHint')}</span>
        </div>
      </div>

      <div class="regions-bar">
        <div class="regions-head">
          <span class="section-eyebrow" data-i18n="regionsTitle">${t('regionsTitle')}</span>
          <span class="count-pill" id="regionCount">0</span>
        </div>
        <div class="region-chips" id="regionChips"></div>
        <div class="regions-actions">
          <button type="button" class="btn btn-subtle" id="regenBtn" data-i18n-title="regenerateTitle" title="${t('regenerateTitle')}" disabled>
            ${ICONS.refresh}<span data-i18n="regenerate">${t('regenerate')}</span>
          </button>
          <button type="button" class="btn btn-subtle btn-danger-ghost" id="clearBtn" disabled>
            ${ICONS.trash}<span data-i18n="clearRegions">${t('clearRegions')}</span>
          </button>
        </div>
      </div>
    </section>

    <aside class="sidebar" id="sidebar" aria-label="Redaction controls">
      <section class="panel">
        <div class="panel-head"><h2 data-i18n="surrogateSection">${t('surrogateSection')}</h2></div>
        <div class="mode-grid" id="modeGrid" role="group" aria-label="${t('surrogateSection')}">${modeButtons}</div>
        <p class="panel-note" data-i18n="surrogateNote">${t('surrogateNote')}</p>
      </section>

      <section class="panel">
        <div class="panel-head"><h2 data-i18n="mosaicSection">${t('mosaicSection')}</h2></div>
        <div class="style-grid" id="styleGrid" role="group" aria-label="${t('mosaicSection')}">${styleButtons}</div>
      </section>

      <section class="panel">
        <div class="panel-head"><h2 data-i18n="paramsSection">${t('paramsSection')}</h2></div>
        <div class="param">
          <div class="param-head"><label for="blockSizeRange" data-i18n="blockSize">${t('blockSize')}</label><output id="blockSizeOut">${config.blockSize} ${t('unitPx')}</output></div>
          <input id="blockSizeRange" class="range" type="range" min="6" max="48" step="1" value="${config.blockSize}">
        </div>
        <div class="param">
          <div class="param-head"><label for="paletteSizeRange" data-i18n="paletteSize">${t('paletteSize')}</label><output id="paletteSizeOut">${config.paletteSize}</output></div>
          <input id="paletteSizeRange" class="range" type="range" min="3" max="8" step="1" value="${config.paletteSize}">
        </div>
        <div class="param">
          <div class="param-head"><label for="weightJitterRange" data-i18n="weightJitter">${t('weightJitter')}</label><output id="weightJitterOut">±${pct(config.weightJitter)}</output></div>
          <input id="weightJitterRange" class="range" type="range" min="0" max="0.3" step="0.01" value="${config.weightJitter}">
        </div>
        <div class="param">
          <div class="param-head"><label for="safetyExpandRange" data-i18n="safetyExpand">${t('safetyExpand')}</label><output id="safetyExpandOut">${config.safetyExpand} ${t('unitPx')}</output></div>
          <input id="safetyExpandRange" class="range" type="range" min="0" max="16" step="1" value="${config.safetyExpand}">
        </div>
        <div class="toggle-row">
          <div class="toggle-copy">
            <label for="antiInkToggle" data-i18n="antiInk">${t('antiInk')}</label>
            <p data-i18n="antiInkDesc">${t('antiInkDesc')}</p>
          </div>
          <label class="switch">
            <input id="antiInkToggle" type="checkbox" ${config.antiInkRatioGuard ? 'checked' : ''}>
            <span class="switch-track" aria-hidden="true"></span>
          </label>
        </div>
        <p class="param-note" data-i18n="colorJitterNote">${t('colorJitterNote')}</p>
      </section>

      <section class="panel audit-panel">
        <div class="panel-head">
          <h2 data-i18n="auditSection">${t('auditSection')}</h2>
          <span class="live-badge"><span class="live-dot"></span><span data-i18n="auditLive">${t('auditLive')}</span></span>
        </div>
        <div class="audit-grid" id="auditGrid" aria-live="polite">
          <div class="audit-row audit-hero">
            <span class="audit-mark mark-ok">✓</span>
            <div class="audit-copy"><span class="audit-label" data-i18n="auditDestroy">${t('auditDestroy')}</span><span class="audit-sub" data-i18n="auditDestroySub">${t('auditDestroySub')}</span></div>
            <strong class="audit-value audit-value-hero">100%</strong>
          </div>
          <div class="audit-row">
            <span class="audit-mark mark-ok">✓</span>
            <div class="audit-copy"><span class="audit-label" data-i18n="auditArch">${t('auditArch')}</span><span class="audit-sub" data-i18n="auditArchSub">${t('auditArchSub')}</span></div>
            <span class="audit-badge badge-ok" data-i18n="auditArchValue">${t('auditArchValue')}</span>
          </div>
          <div class="audit-row">
            <span class="audit-mark mark-ok">✓</span>
            <div class="audit-copy"><span class="audit-label" data-i18n="auditCsprng">${t('auditCsprng')}</span><span class="audit-sub" data-i18n="auditCsprngSub">${t('auditCsprngSub')}</span></div>
            <span class="audit-badge badge-info" data-i18n="auditCsprngValue">${t('auditCsprngValue')}</span>
          </div>
          <div class="audit-row">
            <span class="audit-mark mark-amber" id="auditInkMark">◎</span>
            <div class="audit-copy"><span class="audit-label" data-i18n="auditInk">${t('auditInk')}</span><span class="audit-sub" id="auditInkValue">${t('auditInkStandby')}</span></div>
          </div>
          <div class="audit-row">
            <span class="audit-mark mark-muted">▦</span>
            <div class="audit-copy"><span class="audit-label" data-i18n="auditCovered">${t('auditCovered')}</span><span class="audit-sub audit-mono" id="auditCoveredValue">—</span></div>
          </div>
          <div class="audit-row">
            <span class="audit-mark mark-ok">✓</span>
            <div class="audit-copy"><span class="audit-label" data-i18n="auditClean">${t('auditClean')}</span><span class="audit-sub" id="auditCleanValue">${t('auditCleanValue')}</span></div>
          </div>
        </div>
        <code class="arch-signature">generateSurrogate({ width, height, palette, mode, rng })</code>
      </section>

      <section class="panel export-panel">
        <div class="panel-head"><h2 data-i18n="exportSection">${t('exportSection')}</h2></div>
        <div class="quality-row">
          <label for="qualityRange" data-i18n="quality">${t('quality')}</label>
          <output id="qualityOut">${Math.round(this.state.quality * 100)}%</output>
        </div>
        <input id="qualityRange" class="range" type="range" min="0.5" max="1" step="0.01" value="${this.state.quality}">
        <button type="button" class="btn btn-primary btn-block" id="copyBtn" disabled>
          ${ICONS.copy}<span data-i18n="copyClean">${t('copyClean')}</span>
        </button>
        <div class="export-grid">
          <button type="button" class="btn btn-export" id="exportPngBtn" disabled><span class="fmt">PNG</span><span data-i18n="exportPng">${t('exportPng')}</span></button>
          <button type="button" class="btn btn-export" id="exportJpegBtn" disabled><span class="fmt">JPG</span><span data-i18n="exportJpeg">${t('exportJpeg')}</span></button>
          <button type="button" class="btn btn-export" id="exportWebpBtn" disabled><span class="fmt">WEBP</span><span data-i18n="exportWebp">${t('exportWebp')}</span></button>
        </div>
        <p class="export-note" data-i18n="exportNote">${t('exportNote')}</p>
        <p class="export-note export-note-warn" id="noRegionsNote" data-i18n="noRegionsExportNote" hidden>${t('noRegionsExportNote')}</p>
      </section>
    </aside>
  </main>
  <div class="toast" id="toast" role="status" aria-live="polite"></div>
  <input id="fileInput" type="file" accept="image/*" hidden>
</div>`;
  }

  private collectElements(): Record<string, HTMLElement> {
    const ids = [
      'stageCanvas', 'stageWrap', 'splitUi', 'splitDivider', 'emptyState',
      'emptyChooseBtn', 'dropOverlay', 'stageStatus', 'statusDims', 'statusZoom',
      'stageHint', 'regionChips', 'regionCount', 'regenBtn', 'clearBtn', 'sampleBtn',
      'openBtn', 'fileInput', 'toolRect', 'toolBrush', 'toolPan', 'brushSize',
      'brushSizeOut', 'undoBtn', 'redoBtn', 'zoomOutBtn', 'zoomInBtn', 'fitBtn',
      'zoomLabel', 'blockSizeRange', 'blockSizeOut', 'paletteSizeRange',
      'paletteSizeOut', 'weightJitterRange', 'weightJitterOut', 'safetyExpandRange',
      'safetyExpandOut', 'antiInkToggle', 'auditGrid', 'auditInkValue',
      'auditCoveredValue', 'auditCleanValue', 'auditInkMark', 'modeGrid', 'styleGrid',
      'qualityRange', 'qualityOut', 'copyBtn', 'exportPngBtn', 'exportJpegBtn',
      'exportWebpBtn', 'noRegionsNote', 'toast',
    ];
    const map: Record<string, HTMLElement> = {};
    for (const id of ids) {
      const el = this.root.querySelector<HTMLElement>(`#${id}`);
      if (!el) throw new Error(`Anti-Astra Mosaic: missing element #${id}`);
      map[id] = el;
    }
    return map;
  }

  private byId<T extends HTMLElement>(id: string): T {
    const el = this.els[id];
    if (!el) throw new Error(`Anti-Astra Mosaic: missing element #${id}`);
    return el as T;
  }

  private t(key: MessageKey): string {
    return translate(this.state.locale, key);
  }

  // ---- Event wiring --------------------------------------------------------

  private bindEvents(): void {
    this.byId<HTMLButtonElement>('openBtn').addEventListener('click', () => this.openFilePicker());
    this.byId<HTMLButtonElement>('emptyChooseBtn').addEventListener('click', () => this.openFilePicker());
    const fileInput = this.byId<HTMLInputElement>('fileInput');
    fileInput.addEventListener('change', () => {
      const file = fileInput.files && fileInput.files[0];
      fileInput.value = '';
      if (file) void this.loadFile(file);
    });
    this.byId('sampleBtn').addEventListener('click', () => this.loadSample());

    // View tabs.
    this.root.querySelectorAll<HTMLButtonElement>('[data-view]').forEach((btn) => {
      btn.addEventListener('click', () => this.setViewMode(btn.dataset.view as ViewMode));
    });
    // Language buttons.
    this.root.querySelectorAll<HTMLButtonElement>('[data-locale]').forEach((btn) => {
      btn.addEventListener('click', () => this.setLocale(btn.dataset.locale as Locale));
    });
    // Tool buttons.
    this.root.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach((btn) => {
      btn.addEventListener('click', () => this.setTool(btn.dataset.tool as StageTool));
    });
    this.byId<HTMLInputElement>('brushSize').addEventListener('input', (e) => {
      const value = Number((e.target as HTMLInputElement).value);
      this.state.brushRadius = Number.isFinite(value) ? Math.max(1, value) : 18;
      this.updateConfigLabels();
      this.stage.setConfigView(this.state.config.safetyExpand, this.state.brushRadius);
    });
    this.byId('undoBtn').addEventListener('click', () => this.undo());
    this.byId('redoBtn').addEventListener('click', () => this.redo());
    this.byId('zoomOutBtn').addEventListener('click', () => this.stage.zoomBy(0.8));
    this.byId('zoomInBtn').addEventListener('click', () => this.stage.zoomBy(1.25));
    this.byId('fitBtn').addEventListener('click', () => this.stage.fit());
    this.byId('regenBtn').addEventListener('click', () => this.regenerate());
    this.byId('clearBtn').addEventListener('click', () => this.clearSelections());

    // Surrogate mode & mosaic style.
    this.byId('modeGrid').querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const value = btn.dataset.mode as SurrogateMode;
        if (this.state.config.surrogateMode === value) return;
        this.state.config.surrogateMode = value;
        this.updateActiveControls();
        this.schedulePipeline();
      });
    });
    this.byId('styleGrid').querySelectorAll<HTMLButtonElement>('[data-style]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const value = btn.dataset.style as MosaicStyle;
        if (this.state.config.mosaicStyle === value) return;
        this.state.config.mosaicStyle = value;
        this.updateActiveControls();
        this.schedulePipeline();
      });
    });

    this.bindRange('blockSizeRange', (v) => {
      this.state.config.blockSize = v;
    });
    this.bindRange('paletteSizeRange', (v) => {
      this.state.config.paletteSize = v;
    });
    this.bindRange('weightJitterRange', (v) => {
      this.state.config.weightJitter = v;
    });
    this.bindRange('safetyExpandRange', (v) => {
      this.state.config.safetyExpand = v;
      this.stage.setConfigView(v, this.state.brushRadius);
    });
    this.byId<HTMLInputElement>('antiInkToggle').addEventListener('change', (e) => {
      this.state.config.antiInkRatioGuard = (e.target as HTMLInputElement).checked;
      this.schedulePipeline();
    });
    this.byId<HTMLInputElement>('qualityRange').addEventListener('input', (e) => {
      const value = Number((e.target as HTMLInputElement).value);
      this.state.quality = Number.isFinite(value) ? Math.max(0.1, Math.min(1, value)) : 0.92;
      this.updateConfigLabels();
    });

    // Export actions.
    this.byId('copyBtn').addEventListener('click', () => void this.handleCopy());
    this.byId('exportPngBtn').addEventListener('click', () => void this.handleExport('png'));
    this.byId('exportJpegBtn').addEventListener('click', () => void this.handleExport('jpeg'));
    this.byId('exportWebpBtn').addEventListener('click', () => void this.handleExport('webp'));

    // Local file intake: drag/drop and clipboard paste.
    window.addEventListener('dragenter', this.handleDragEnter);
    window.addEventListener('dragover', this.handleDragOver);
    window.addEventListener('dragleave', this.handleDragLeave);
    window.addEventListener('drop', this.handleDrop);
    window.addEventListener('paste', this.handlePaste);
    window.addEventListener('keydown', this.handleGlobalKeyDown);
  }

  private bindRange(id: string, apply: (value: number) => void): void {
    const input = this.byId<HTMLInputElement>(id);
    input.addEventListener('input', () => {
      const value = Number(input.value);
      if (!Number.isFinite(value)) return;
      apply(value);
      this.updateConfigLabels();
      this.schedulePipeline();
    });
  }

  private openFilePicker(): void {
    this.byId<HTMLInputElement>('fileInput').click();
  }

  // ---- Global shortcuts / drag & drop / paste ------------------------------

  private handleGlobalKeyDown = (e: KeyboardEvent): void => {
    if (isEditableTarget(e.target)) return;
    const key = e.key.toLowerCase();
    const mod = e.ctrlKey || e.metaKey;
    if (mod && key === 'z') {
      e.preventDefault();
      if (e.shiftKey) this.redo();
      else this.undo();
      return;
    }
    if (mod && key === 'y') {
      e.preventDefault();
      this.redo();
      return;
    }
    if (mod || e.altKey) return;
    if (key === 'r') {
      this.setTool('rect');
    } else if (key === 'b') {
      this.setTool('brush');
    } else if (key === 'h') {
      this.setTool('pan');
    } else if (key === 'delete' || key === 'backspace') {
      if (this.state.selectedId) {
        e.preventDefault();
        this.deleteRegion(this.state.selectedId);
      }
    } else if (key === 'escape') {
      this.selectRegion(null);
    }
  };

  private hasDraggedFiles(e: DragEvent): boolean {
    const dt = e.dataTransfer;
    if (!dt) return false;
    if (dt.types && Array.from(dt.types).includes('Files')) return true;
    return dt.files !== undefined && dt.files.length > 0;
  }

  private setDropActive(active: boolean): void {
    this.byId('dropOverlay').classList.toggle('active', active);
    this.byId('stageWrap').classList.toggle('drag-active', active);
  }

  private handleDragEnter = (e: DragEvent): void => {
    if (!this.hasDraggedFiles(e)) return;
    e.preventDefault();
    this.state.dragDepth++;
    this.setDropActive(true);
  };

  private handleDragOver = (e: DragEvent): void => {
    if (!this.hasDraggedFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    this.setDropActive(true);
  };

  private handleDragLeave = (e: DragEvent): void => {
    // dragenter only increments for file drags, so any dragleave safely
    // decrements the depth even when the browser hides dataTransfer.types.
    this.state.dragDepth = Math.max(0, this.state.dragDepth - 1);
    if (this.state.dragDepth === 0) this.setDropActive(false);
    void e;
  };

  private handleDrop = (e: DragEvent): void => {
    if (!this.hasDraggedFiles(e)) return;
    e.preventDefault();
    this.state.dragDepth = 0;
    this.setDropActive(false);
    const files = e.dataTransfer?.files;
    const file = files && files[0];
    if (file) {
      void this.loadFile(file);
    } else {
      this.showToast(this.t('toastNotImage'), 'error');
    }
  };

  private handlePaste = (e: ClipboardEvent): void => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of Array.from(items)) {
      if (!item.type.startsWith('image/')) continue;
      const file = item.getAsFile();
      if (file) {
        e.preventDefault();
        void this.loadFile(file);
      }
      return;
    }
  };

  // ---- Image intake --------------------------------------------------------

  private async loadFile(file: File): Promise<void> {
    if (!file.type.startsWith('image/')) {
      this.showToast(this.t('toastNotImage'), 'error');
      return;
    }
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.decoding = 'async';
      const loaded = new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error('image-decode-failed'));
      });
      img.src = url;
      await loaded;
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      if (!w || !h) throw new Error('empty-image');
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('no-2d-context');
      ctx.drawImage(img, 0, 0, w, h);
      const pixels = ctx.getImageData(0, 0, w, h);
      // Copy into a plain ImageDataLike; the decoded file itself is dropped.
      const image: ImageDataLike = {
        width: w,
        height: h,
        data: new Uint8ClampedArray(pixels.data),
      };
      this.loadImageData(image, [], 'toastLoaded');
    } catch (err) {
      console.warn('Anti-Astra Mosaic: failed to load image', err);
      this.showToast(this.t('toastLoadError'), 'error');
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  private loadSample(): void {
    try {
      const sample = createSampleImage(this.state.locale);
      const initial = sample.suggestedRects.map<RectSelection>((r, index) => ({
        id: `sel-${index + 1}`,
        kind: 'rect',
        x: r.x,
        y: r.y,
        width: r.width,
        height: r.height,
      }));
      this.loadImageData(sample.image, initial, 'toastSample');
    } catch (err) {
      console.error('Anti-Astra Mosaic: failed to create sample image', err);
      this.showToast(this.t('toastProcessingError'), 'error');
    }
  }

  private loadImageData(
    image: ImageDataLike,
    initialSelections: SelectionRegion[],
    toastKey: MessageKey,
  ): void {
    this.cancelPendingFrame();
    this.state.image = image;
    this.state.result = null;
    this.state.pipelineDirty = true;
    this.state.selections = initialSelections.map(cloneSelection);
    this.state.selectedId =
      this.state.selections.length > 0 ? this.state.selections[0]!.id : null;
    this.state.nextRegionNumber = this.state.selections.length + 1;
    this.state.undoStack =
      initialSelections.length > 0
        ? [{ selections: [], selectedId: null }]
        : [];
    this.state.redoStack = [];
    this.state.dragDepth = 0;
    this.setDropActive(false);

    this.stage.setSource(image);
    this.stage.setConfigView(this.state.config.safetyExpand, this.state.brushRadius);
    this.stage.setTool(this.state.tool);
    this.stage.setViewMode(this.state.viewMode);
    this.stage.setSelections(this.state.selections, this.state.selectedId);

    this.updateRegionsUI();
    this.updateHistoryButtons();
    this.updateStatus();
    this.updateExportState();
    this.runPipelineNow();
    this.showToast(this.t(toastKey), 'success');
  }

  // ---- Pipeline scheduling -------------------------------------------------

  private schedulePipeline(): void {
    if (!this.state.image) return;
    this.state.pipelineDirty = true;
    if (this.state.pendingFrame !== null) return;
    this.state.pendingFrame = window.requestAnimationFrame(() => {
      this.state.pendingFrame = null;
      if (this.state.pipelineDirty) this.runPipelineNow();
    });
  }

  private cancelPendingFrame(): void {
    if (this.state.pendingFrame !== null) {
      window.cancelAnimationFrame(this.state.pendingFrame);
      this.state.pendingFrame = null;
    }
  }

  private ensurePipeline(): PipelineResult | null {
    if (!this.state.image) return null;
    this.cancelPendingFrame();
    if (this.state.pipelineDirty || !this.state.result) {
      this.runPipelineNow();
    }
    return this.state.result;
  }

  private runPipelineNow(): void {
    if (!this.state.image) {
      this.state.result = null;
      this.state.pipelineDirty = false;
      this.stage.setResult(null);
      this.updateAudit();
      this.updateExportState();
      return;
    }
    this.cancelPendingFrame();
    try {
      const result = redactImage(
        this.state.image,
        this.state.selections,
        { ...this.state.config },
        createCryptoRng(),
      );
      this.state.result = result;
      this.state.pipelineDirty = false;
      this.stage.setResult(result);
    } catch (err) {
      console.error('Anti-Astra Mosaic: redaction pipeline failed', err);
      this.state.result = null;
      this.state.pipelineDirty = false;
      this.stage.setResult(null);
      this.showToast(this.t('toastProcessingError'), 'error');
    }
    this.updateAudit();
    this.updateExportState();
  }

  private regenerate(): void {
    if (!this.state.image) return;
    // A fresh redactImage() call creates a new CSPRNG stream; no seed is stored.
    this.runPipelineNow();
  }

  // ---- Selection management / history --------------------------------------

  private currentSnapshot(): SelectionSnapshot {
    return {
      selections: this.state.selections.map(cloneSelection),
      selectedId: this.state.selectedId,
    };
  }

  private handleAddRegion(region: NewSelectionRegion): void {
    const id = `sel-${this.state.nextRegionNumber++}`;
    let created: SelectionRegion;
    if (region.kind === 'rect') {
      created = {
        id,
        kind: 'rect',
        x: region.x,
        y: region.y,
        width: region.width,
        height: region.height,
      };
    } else {
      created = {
        id,
        kind: 'brush',
        points: region.points.map((p) => ({ x: p.x, y: p.y })),
        radius: region.radius,
      };
    }
    this.commitSelectionChange([...this.state.selections, created], id);
  }

  private commitSelectionChange(
    selections: SelectionRegion[],
    selectedId: string | null,
  ): void {
    this.state.undoStack.push(this.currentSnapshot());
    if (this.state.undoStack.length > 60) this.state.undoStack.shift();
    this.state.redoStack = [];
    this.state.selections = selections;
    this.state.selectedId = selectedId;
    this.stage.setSelections(selections, selectedId);
    this.updateRegionsUI();
    this.updateHistoryButtons();
    this.schedulePipeline();
  }

  private selectRegion(id: string | null): void {
    if (this.state.selectedId === id) return;
    this.state.selectedId = id;
    this.stage.setSelections(this.state.selections, id);
    this.updateRegionsUI();
  }

  private deleteRegion(id: string): void {
    const next = this.state.selections.filter((r) => r.id !== id);
    if (next.length === this.state.selections.length) return;
    const nextSelected = this.state.selectedId === id ? null : this.state.selectedId;
    this.commitSelectionChange(next, nextSelected);
  }

  private clearSelections(): void {
    if (this.state.selections.length === 0) return;
    this.commitSelectionChange([], null);
  }

  private undo(): void {
    const prev = this.state.undoStack.pop();
    if (!prev) return;
    this.state.redoStack.push(this.currentSnapshot());
    this.state.selections = prev.selections;
    this.state.selectedId = prev.selectedId;
    this.stage.setSelections(prev.selections, prev.selectedId);
    this.updateRegionsUI();
    this.updateHistoryButtons();
    this.schedulePipeline();
  }

  private redo(): void {
    const next = this.state.redoStack.pop();
    if (!next) return;
    this.state.undoStack.push(this.currentSnapshot());
    this.state.selections = next.selections;
    this.state.selectedId = next.selectedId;
    this.stage.setSelections(next.selections, next.selectedId);
    this.updateRegionsUI();
    this.updateHistoryButtons();
    this.schedulePipeline();
  }

  private updateHistoryButtons(): void {
    this.byId<HTMLButtonElement>('undoBtn').disabled = this.state.undoStack.length === 0;
    this.byId<HTMLButtonElement>('redoBtn').disabled = this.state.redoStack.length === 0;
  }

  // ---- UI refreshers -------------------------------------------------------

  private setTool(tool: StageTool): void {
    this.state.tool = tool;
    this.stage.setTool(tool);
    this.updateActiveControls();
  }

  private setViewMode(mode: ViewMode): void {
    if (this.state.viewMode === mode) return;
    this.state.viewMode = mode;
    this.stage.setViewMode(mode);
    this.updateActiveControls();
  }

  private setLocale(locale: Locale): void {
    if (locale !== 'zh-CN' && locale !== 'en') return;
    if (this.state.locale === locale) return;
    this.state.locale = locale;
    this.applyLocale();
  }

  private updateActiveControls(): void {
    this.root.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach((btn) => {
      const active = btn.dataset.tool === this.state.tool;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    this.root.querySelectorAll<HTMLButtonElement>('[data-view]').forEach((btn) => {
      const active = btn.dataset.view === this.state.viewMode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    this.root.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((btn) => {
      const active = btn.dataset.mode === this.state.config.surrogateMode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    this.root.querySelectorAll<HTMLButtonElement>('[data-style]').forEach((btn) => {
      const active = btn.dataset.style === this.state.config.mosaicStyle;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    this.root.querySelectorAll<HTMLButtonElement>('[data-locale]').forEach((btn) => {
      const active = btn.dataset.locale === this.state.locale;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }

  private syncControlsFromState(): void {
    (this.byId<HTMLInputElement>('brushSize')).value = String(this.state.brushRadius);
    (this.byId<HTMLInputElement>('qualityRange')).value = String(this.state.quality);
    this.updateActiveControls();
    this.updateConfigLabels();
  }

  private updateConfigLabels(): void {
    const c = this.state.config;
    const px = this.t('unitPx');
    this.byId('blockSizeOut').textContent = `${c.blockSize} ${px}`;
    this.byId('paletteSizeOut').textContent = String(c.paletteSize);
    this.byId('weightJitterOut').textContent = `±${Math.round(c.weightJitter * 100)}%`;
    this.byId('safetyExpandOut').textContent = `${c.safetyExpand} ${px}`;
    this.byId('brushSizeOut').textContent = `${Math.round(this.state.brushRadius)} ${px}`;
    this.byId('qualityOut').textContent = `${Math.round(this.state.quality * 100)}%`;
  }

  private updateRegionsUI(): void {
    const container = this.byId('regionChips');
    const regions = this.state.selections;
    this.byId('regionCount').textContent = String(regions.length);
    this.byId<HTMLButtonElement>('regenBtn').disabled = !this.state.image;
    this.byId<HTMLButtonElement>('clearBtn').disabled = regions.length === 0;
    container.replaceChildren();
    if (regions.length === 0) {
      const empty = document.createElement('span');
      empty.className = 'regions-empty';
      empty.textContent = this.t('regionsEmpty');
      container.appendChild(empty);
      return;
    }
    const px = this.t('unitPx');
    regions.forEach((region, index) => {
      const selected = region.id === this.state.selectedId;
      const chip = document.createElement('div');
      chip.className = `region-chip${selected ? ' selected' : ''}`;
      chip.style.setProperty('--chip-color', CHIP_COLORS[index % CHIP_COLORS.length]!);

      const main = document.createElement('button');
      main.type = 'button';
      main.className = 'chip-main';
      main.setAttribute('aria-pressed', String(selected));
      const idx = document.createElement('span');
      idx.className = 'chip-index';
      idx.textContent = `#${index + 1}`;
      const kind = document.createElement('span');
      kind.className = 'chip-kind';
      kind.textContent =
        region.kind === 'rect' ? this.t('regionRect') : this.t('regionBrush');
      const meta = document.createElement('span');
      meta.className = 'chip-meta';
      if (region.kind === 'rect') {
        const w = Math.max(0, Math.round(region.width));
        const h = Math.max(0, Math.round(region.height));
        meta.textContent = `${w}×${h} ${px}`;
      } else {
        const r = Math.round(region.radius);
        meta.textContent = `r${r} ${px} · ${region.points.length} pt`;
      }
      main.append(idx, kind, meta);
      main.addEventListener('click', () => this.selectRegion(region.id));

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'chip-del';
      del.title = this.t('deleteRegionTitle');
      del.setAttribute('aria-label', `${this.t('deleteRegionTitle')} #${index + 1}`);
      del.textContent = '×';
      del.addEventListener('click', (ev) => {
        ev.stopPropagation();
        this.deleteRegion(region.id);
      });
      chip.append(main, del);
      container.appendChild(chip);
    });
  }

  private handleZoomChange(): void {
    this.updateStatus();
  }

  private updateStatus(): void {
    const img = this.state.image;
    const empty = this.byId('emptyState');
    const dims = this.byId('statusDims');
    const zoom = this.byId('statusZoom');
    const hint = this.byId('stageHint');
    empty.hidden = img !== null;
    dims.hidden = img === null;
    zoom.hidden = img === null;
    hint.hidden = img === null;
    this.byId('stageWrap').classList.toggle('has-image', img !== null);
    if (img) {
      dims.textContent = `${img.width} × ${img.height} ${this.t('unitPx')}`;
      const pct = Math.round(this.stage.getZoom() * 100);
      this.byId('zoomLabel').textContent = `${pct}%`;
      zoom.textContent = formatMessage(this.state.locale, 'statusZoom', { pct });
      this.byId('statusDims').hidden = false;
      this.byId('statusZoom').hidden = false;
    }
    this.byId<HTMLButtonElement>('regenBtn').disabled = !img;
  }

  private updateAudit(): void {
    const res = this.state.result;
    const img = this.state.image;
    const covered = this.byId('auditCoveredValue');
    const ink = this.byId('auditInkValue');
    const clean = this.byId('auditCleanValue');
    const inkMark = this.byId('auditInkMark');
    clean.textContent = this.t('auditCleanValue');

    if (!img || !res) {
      covered.textContent = this.t('auditNoImage');
      ink.textContent = this.t('auditInkStandby');
      inkMark.className = 'audit-mark mark-muted';
      inkMark.textContent = '◎';
      return;
    }

    const totalPx = Math.max(1, img.width * img.height);
    const coveredPx = res.summary.coveredPixels;
    const pct = (coveredPx / totalPx) * 100;
    covered.textContent =
      `${coveredPx.toLocaleString(this.state.locale)} px · ${pct.toFixed(1)}%`;

    if (!this.state.config.antiInkRatioGuard) {
      ink.textContent = this.t('auditInkOff');
      inkMark.className = 'audit-mark mark-muted';
      inkMark.textContent = '○';
    } else if (this.state.selections.length === 0) {
      ink.textContent = this.t('auditInkStandby');
      inkMark.className = 'audit-mark mark-amber';
      inkMark.textContent = '◎';
    } else if (res.summary.inkGuardTriggeredRegions > 0) {
      ink.textContent = formatMessage(this.state.locale, 'auditInkTriggered', {
        n: res.summary.inkGuardTriggeredRegions,
      });
      inkMark.className = 'audit-mark mark-amber';
      inkMark.textContent = '!';
    } else {
      ink.textContent = this.t('auditInkArmed');
      inkMark.className = 'audit-mark mark-ok';
      inkMark.textContent = '✓';
    }
  }

  private updateExportState(): void {
    const hasImage = this.state.image !== null;
    const buttons: Array<HTMLButtonElement> = [
      this.byId('copyBtn'),
      this.byId('exportPngBtn'),
      this.byId('exportJpegBtn'),
      this.byId('exportWebpBtn'),
    ];
    for (const btn of buttons) {
      btn.disabled = !hasImage || this.state.exporting;
      btn.title = hasImage ? '' : this.t('exportDisabledTitle');
    }
    this.byId('noRegionsNote').hidden = !(
      hasImage && this.state.selections.length === 0
    );
  }

  private applyLocale(): void {
    document.documentElement.lang = this.state.locale;
    this.root.querySelectorAll<HTMLElement>('[data-i18n]').forEach((el) => {
      const key = el.dataset.i18n as MessageKey;
      el.textContent = this.t(key);
    });
    this.root.querySelectorAll<HTMLElement>('[data-i18n-title]').forEach((el) => {
      const key = el.dataset.i18nTitle as MessageKey;
      const text = this.t(key);
      el.title = text;
      // Icon-only buttons (zoom + / −, etc.) need an accessible name.
      if (
        el.classList.contains('icon-btn') ||
        !(el.textContent ?? '').trim()
      ) {
        el.setAttribute('aria-label', text);
      }
    });
    this.updateActiveControls();
    this.updateConfigLabels();
    this.updateRegionsUI();
    this.updateHistoryButtons();
    this.updateStatus();
    this.updateAudit();
    this.updateExportState();
    // Split labels are inside the stage overlay; they are translated above via
    // [data-i18n], so only a re-render is needed for the status layout.
    this.stage.render();
  }

  // ---- Clean-room export actions -------------------------------------------

  private async handleCopy(): Promise<void> {
    if (this.state.exporting) return;
    const result = this.ensurePipeline();
    if (!this.state.image || !result) {
      this.showToast(this.t('toastNoImage'), 'error');
      return;
    }
    this.state.exporting = true;
    this.updateExportState();
    try {
      await copyCleanImageToClipboard(result.final);
      this.showToast(this.t('toastCopied'), 'success');
    } catch (err) {
      console.warn('Anti-Astra Mosaic: clipboard copy failed', err);
      this.showToast(this.t('toastCopyFailed'), 'error');
    } finally {
      this.state.exporting = false;
      this.updateExportState();
    }
  }

  private async handleExport(format: ExportFormat): Promise<void> {
    if (this.state.exporting) return;
    const result = this.ensurePipeline();
    if (!this.state.image || !result) {
      this.showToast(this.t('toastNoImage'), 'error');
      return;
    }
    this.state.exporting = true;
    this.updateExportState();
    try {
      await downloadCleanImage(result.final, format, this.state.quality);
      this.showToast(
        formatMessage(this.state.locale, 'toastExported', {
          format: format.toUpperCase(),
        }),
        'success',
      );
    } catch (err) {
      console.warn('Anti-Astra Mosaic: clean export failed', err);
      this.showToast(this.t('toastExportFailed'), 'error');
    } finally {
      this.state.exporting = false;
      this.updateExportState();
    }
  }

  private showToast(message: string, kind: 'info' | 'success' | 'error'): void {
    const toast = this.byId('toast');
    toast.textContent = message;
    toast.dataset.kind = kind;
    toast.classList.add('show');
    if (this.toastTimer !== null) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      toast.classList.remove('show');
      this.toastTimer = null;
    }, 3000);
  }
}
