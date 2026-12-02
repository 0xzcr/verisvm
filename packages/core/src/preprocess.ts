/**
 * Turn a free-hand drawing into the 64 features the model expects, reproducing the
 * UCI optdigits pipeline: the digit's bounding box is scaled into a 32x32 bitmap,
 * then the "on" pixels in each 4x4 block are counted (8x8 grid of values 0..16).
 *
 * Works on any alpha/intensity raster (e.g. CanvasRenderingContext2D.getImageData().data
 * sampled at the alpha channel), so it is testable outside the browser.
 */

export interface PreprocessResult {
  features: number[]; // 64 values in [0, 16], row-major 8x8
  bitmap: number[]; // 32x32 binary bitmap (row-major), useful for previews
}

export interface PreprocessOptions {
  /** Intensity (0..255) above which a source pixel counts as ink. */
  inkThreshold?: number;
  /** Fraction of a target cell that must be covered to switch it on. */
  coverThreshold?: number;
  /** Size of the longest side of the digit inside the 32x32 frame. */
  fitSize?: number;
}

export function featuresFromIntensity(
  intensity: ArrayLike<number>,
  width: number,
  height: number,
  opts: PreprocessOptions = {},
): PreprocessResult | null {
  const inkThreshold = opts.inkThreshold ?? 48;
  const coverThreshold = opts.coverThreshold ?? 0.22;
  const fit = opts.fitSize ?? 32;

  // 1. Bounding box of the ink.
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (intensity[y * width + x] > inkThreshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;

  const bw = maxX - minX + 1;
  const bh = maxY - minY + 1;
  const scale = fit / Math.max(bw, bh); // target px per source px (aspect preserved)
  const tw = bw * scale;
  const th = bh * scale;
  const offX = (32 - tw) / 2;
  const offY = (32 - th) / 2;

  // 2. Rasterize into 32x32 by supersampling each target pixel back into the source.
  const bitmap = new Array<number>(32 * 32).fill(0);
  const S = 4; // samples per axis
  for (let ty = 0; ty < 32; ty++) {
    for (let tx = 0; tx < 32; tx++) {
      let hits = 0;
      let total = 0;
      for (let sy = 0; sy < S; sy++) {
        for (let sx = 0; sx < S; sx++) {
          const u = (tx + (sx + 0.5) / S - offX) / scale;
          const v = (ty + (sy + 0.5) / S - offY) / scale;
          total++;
          if (u < 0 || v < 0 || u >= bw || v >= bh) continue;
          const px = minX + Math.floor(u);
          const py = minY + Math.floor(v);
          if (intensity[py * width + px] > inkThreshold) hits++;
        }
      }
      bitmap[ty * 32 + tx] = hits / total >= coverThreshold ? 1 : 0;
    }
  }

  // 3. Count on-pixels per 4x4 block.
  const features = new Array<number>(64).fill(0);
  for (let by = 0; by < 8; by++) {
    for (let bx = 0; bx < 8; bx++) {
      let count = 0;
      for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) count += bitmap[(by * 4 + y) * 32 + bx * 4 + x];
      features[by * 8 + bx] = count;
    }
  }
  return { features, bitmap };
}
