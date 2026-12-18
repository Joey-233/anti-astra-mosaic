/**
 * Cryptographically secure randomness for Anti-Astra Mosaic.
 *
 * There is intentionally NO non-cryptographic PRNG fallback and NO persistent seed:
 * if the platform CSPRNG is unavailable we fail loudly instead of silently
 * degrading to predictable output.
 */

export interface CSPRNG {
  /** Uniform float in [0, 1). */
  randomFloat(): number;
  /** Uniform float in [min, max) (bounds are swapped if reversed). */
  randomRange(min: number, max: number): number;
  /** Uniform integer in [min, maxInclusive], using rejection sampling. */
  randomInt(min: number, maxInclusive: number): number;
  /** In-place Fisher-Yates shuffle; returns the same array. */
  shuffle<T>(arr: T[]): T[];
  /**
   * Picks an index proportional to `weights`. Non-positive / non-finite
   * weights count as zero. If no positive mass exists, falls back to a
   * uniform CSPRNG pick. Returns -1 only for an empty array.
   */
  pickWeighted(weights: number[]): number;
}

const POOL_SIZE = 256;
const UINT32_RANGE = 0x1_0000_0000;

function getCrypto(): Crypto {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (!c || typeof c.getRandomValues !== 'function') {
    throw new Error(
      'Anti-Astra Mosaic: WebCrypto getRandomValues is unavailable; refusing to use a non-cryptographic RNG.',
    );
  }
  return c;
}

class WebCryptoRng implements CSPRNG {
  private readonly crypto: Crypto;
  private readonly pool = new Uint32Array(POOL_SIZE);
  private cursor = POOL_SIZE;

  constructor() {
    this.crypto = getCrypto();
  }

  private nextUint32(): number {
    if (this.cursor >= POOL_SIZE) {
      this.crypto.getRandomValues(this.pool);
      this.cursor = 0;
    }
    return this.pool[this.cursor++]!;
  }

  randomFloat(): number {
    // 32 random bits give a uniform value in [0, 1) over 2^32 buckets.
    return this.nextUint32() / UINT32_RANGE;
  }

  randomRange(min: number, max: number): number {
    if (max < min) {
      const t = min;
      min = max;
      max = t;
    }
    return min + (max - min) * this.randomFloat();
  }

  randomInt(min: number, maxInclusive: number): number {
    let lo = Math.ceil(min);
    let hi = Math.floor(maxInclusive);
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
      throw new RangeError('CSPRNG.randomInt requires finite bounds.');
    }
    if (hi < lo) {
      const t = lo;
      lo = hi;
      hi = t;
    }
    const span = hi - lo + 1;
    if (span <= 0 || span > UINT32_RANGE) {
      // Practically unreachable for image-sized ranges.
      return Math.floor(this.randomRange(lo, hi + 1));
    }
    // Rejection sampling removes modulo bias.
    const limit = Math.floor(UINT32_RANGE / span) * span;
    let x = this.nextUint32();
    while (x >= limit) {
      x = this.nextUint32();
    }
    return lo + (x % span);
  }

  shuffle<T>(arr: T[]): T[] {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = this.randomInt(0, i);
      const tmp = arr[i]!;
      arr[i] = arr[j]!;
      arr[j] = tmp;
    }
    return arr;
  }

  pickWeighted(weights: number[]): number {
    const n = weights.length;
    if (n === 0) return -1;

    let total = 0;
    const safe = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      const w = weights[i]!;
      const v = Number.isFinite(w) && w > 0 ? w : 0;
      safe[i] = v;
      total += v;
    }
    if (!(total > 0) || !Number.isFinite(total)) {
      return this.randomInt(0, n - 1);
    }

    let threshold = this.randomFloat() * total;
    let lastPositive = 0;
    for (let i = 0; i < n; i++) {
      const v = safe[i]!;
      if (v > 0) {
        lastPositive = i;
        threshold -= v;
        if (threshold < 0) return i;
      }
    }
    // Floating-point round-off can only leave us at the tail.
    return lastPositive;
  }
}

/**
 * Creates a fresh CSPRNG backed by `globalThis.crypto.getRandomValues`.
 * Available in modern browsers and Node.js 20+ (including Vitest).
 * No seed is persisted between calls.
 */
export function createCryptoRng(): CSPRNG {
  return new WebCryptoRng();
}
