import { describe, expect, it } from "vitest";
import { sampleTopStripThemeColor } from "../electron/main/browser/tabThemeSampler";

function makeBgraBuffer(
  width: number,
  height: number,
  fill: { r: number; g: number; b: number; a?: number },
): Buffer {
  const buf = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const offset = i * 4;
    buf[offset] = fill.b;
    buf[offset + 1] = fill.g;
    buf[offset + 2] = fill.r;
    buf[offset + 3] = fill.a ?? 255;
  }
  return buf;
}

describe("tabThemeSampler", () => {
  it("extracts dominant dark header hex and marks isDark=true", () => {
    const buf = makeBgraBuffer(200, 6, { r: 31, g: 31, b: 31 });
    const sampled = sampleTopStripThemeColor(buf, 200, 6);
    expect(sampled).toEqual({
      color: "#1f1f1f",
      isDark: true,
    });
  });

  it("extracts dominant light page top hex and marks isDark=false", () => {
    const buf = makeBgraBuffer(200, 6, { r: 245, g: 248, b: 252 });
    const sampled = sampleTopStripThemeColor(buf, 200, 6);
    expect(sampled).toEqual({
      color: "#f5f8fc",
      isDark: false,
    });
  });

  it("ignores transparent strips and side-edge accents outside the center band", () => {
    const transparent = makeBgraBuffer(100, 6, { r: 20, g: 20, b: 20, a: 0 });
    expect(sampleTopStripThemeColor(transparent, 100, 6)).toBeNull();

    const mostlyWhiteWithLeftEdgeBadge = makeBgraBuffer(200, 6, { r: 255, g: 255, b: 255 });
    for (let y = 0; y < 6; y += 1) {
      for (let x = 0; x < 16; x += 1) {
        const offset = (y * 200 + x) * 4;
        mostlyWhiteWithLeftEdgeBadge[offset] = 0;
        mostlyWhiteWithLeftEdgeBadge[offset + 1] = 0;
        mostlyWhiteWithLeftEdgeBadge[offset + 2] = 220;
        mostlyWhiteWithLeftEdgeBadge[offset + 3] = 255;
      }
    }
    const sampled = sampleTopStripThemeColor(mostlyWhiteWithLeftEdgeBadge, 200, 6);
    expect(sampled).toEqual({
      color: "#ffffff",
      isDark: false,
    });
  });

  it("returns null on invalid or undersized buffers", () => {
    expect(sampleTopStripThemeColor(Buffer.alloc(10), 100, 6)).toBeNull();
    expect(sampleTopStripThemeColor(Buffer.alloc(0), 0, 6)).toBeNull();
  });
});
