/** Public core surface for tests, workers and embedders. */
export * from './types';
export * from './rng';
export * from './palette';
export * from './surrogate';
export * from './mosaic';
export {
  buildSelectionMask,
  redactImage,
  redactRegionWithRegenerate,
} from './pipeline';
export type { SelectionMask } from './pipeline';

