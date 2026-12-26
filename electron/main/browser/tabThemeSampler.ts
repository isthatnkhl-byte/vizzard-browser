export interface SampledTopTheme {
  color: string;
  isDark: boolean;
}

/**
 * Extracts the dominant top-strip color from an Electron NativeImage BGRA bitmap buffer.
 * Samples the horizontal center band (10%..90%) across top rows so side edges/logos do not skew the bar.
 */
export function sampleTopStripThemeColor(
  bitmap: Buffer,
  width: number,
  height: number,
): SampledTopTheme | null {
  if (!bitmap || width <= 0 || height <= 0 || bitmap.length < width * height * 4) {
    return null;
  }

  const startX = Math.max(0, Math.floor(width * 0.1));
  const endX = Math.min(width - 1, Math.floor(width * 0.9));
  const stepX = Math.max(1, Math.floor((endX - startX) / 28));
  const rows = height >= 5 ? [1, 2, 3, 4] : [Math.floor(height / 2)];

  const buckets = new Map<string, { count: number; rSum: number; gSum: number; bSum: number }>();

  for (const y of rows) {
    for (let x = startX; x <= endX; x += stepX) {
      const idx = (y * width + x) * 4;
      const b = bitmap[idx] ?? 0;
      const g = bitmap[idx + 1] ?? 0;
      const r = bitmap[idx + 2] ?? 0;
      const a = bitmap[idx + 3] ?? 255;
      if (a < 180) continue;

      const key = `${r >> 3}:${g >> 3}:${b >> 3}`;
      let entry = buckets.get(key);
      if (!entry) {
        entry = { count: 0, rSum: 0, gSum: 0, bSum: 0 };
        buckets.set(key, entry);
      }
      entry.count += 1;
      entry.rSum += r;
      entry.gSum += g;
      entry.bSum += b;
    }
  }

  if (buckets.size === 0) return null;

  let best: { count: number; rSum: number; gSum: number; bSum: number } | null = null;
  for (const entry of buckets.values()) {
    if (!best || entry.count > best.count) {
      best = entry;
    }
  }
  if (!best || best.count === 0) return null;

  const r = Math.round(best.rSum / best.count);
  const g = Math.round(best.gSum / best.count);
  const b = Math.round(best.bSum / best.count);
  const hex = `#${[r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("")}`;
  const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  return {
    color: hex,
    isDark: luminance < 0.56,
  };
}
