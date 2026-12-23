import { describe, expect, it } from "vitest";
import {
  buildSearchWrapParticles,
  sampleParticlesFromRgba,
  SEARCH_TRAIL_PARTICLE_COUNT,
  SEARCH_WRAP_PARTICLE_COUNT
} from "../src/components/ParticleWordmark";

describe("ParticleWordmark depth particle sampling", () => {
  it("extracts luminous non-transparent pixels with depth factors and normalized coordinates", () => {
    const w = 10;
    const h = 4;
    const rgba = new Uint8ClampedArray(w * h * 4);

    // Pixel (2, 1): bright neon green opaque
    const idx1 = (1 * w + 2) * 4;
    rgba[idx1] = 80;
    rgba[idx1 + 1] = 255;
    rgba[idx1 + 2] = 130;
    rgba[idx1 + 3] = 255;

    // Pixel (7, 2): transparent -> ignored
    const idx2 = (2 * w + 7) * 4;
    rgba[idx2] = 80;
    rgba[idx2 + 1] = 255;
    rgba[idx2 + 2] = 130;
    rgba[idx2 + 3] = 0;

    // Pixel (8, 3): dark opaque -> ignored by luminance gate
    const idx3 = (3 * w + 8) * 4;
    rgba[idx3] = 2;
    rgba[idx3 + 1] = 4;
    rgba[idx3 + 2] = 2;
    rgba[idx3 + 3] = 255;

    const particles = sampleParticlesFromRgba(rgba, w, h, 500);
    expect(particles).toHaveLength(1);
    expect(particles[0].nx).toBeCloseTo(2 / w);
    expect(particles[0].ny).toBeCloseTo(1 / h);
    expect(particles[0].z).toBeGreaterThanOrEqual(0.45);
    expect(particles[0].z).toBeLessThanOrEqual(1.35);
    expect(particles[0].g).toBeGreaterThanOrEqual(240);
  });

  it("caps particle count via adaptive stride for large images", () => {
    const w = 120;
    const h = 40;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i += 1) {
      rgba[i * 4] = 74;
      rgba[i * 4 + 1] = 255;
      rgba[i * 4 + 2] = 120;
      rgba[i * 4 + 3] = 255;
    }

    const particles = sampleParticlesFromRgba(rgba, w, h, 300);
    expect(particles.length).toBeGreaterThan(0);
    expect(particles.length).toBeLessThanOrEqual(450);
    expect(particles[0].size).toBeGreaterThanOrEqual(1.9);
    expect(particles[0].phase).toBeGreaterThanOrEqual(0);
    expect(particles[0].phase).toBeLessThanOrEqual(Math.PI * 2);
  });

  it("returns empty array for invalid or empty buffers", () => {
    expect(sampleParticlesFromRgba(new Uint8ClampedArray(0), 0, 0)).toEqual([]);
    expect(sampleParticlesFromRgba(new Uint8ClampedArray(16), 2, 2)).toEqual([]);
  });

  it("builds tapered lowercase-a trail and thin perimeter search wrap particles", () => {
    const particles = buildSearchWrapParticles({
      logoWidth: 900,
      logoHeight: 243,
      searchLeft: 10,
      searchTop: 263,
      searchWidth: 880,
      searchHeight: 56
    });
    expect(particles).toHaveLength(SEARCH_TRAIL_PARTICLE_COUNT + SEARCH_WRAP_PARTICLE_COUNT);

    // Trail begins near the lowercase "a" right-side stem and tapers down to thinner dots on search wrap.
    const trailStart = particles[0];
    const trailEnd = particles[SEARCH_TRAIL_PARTICLE_COUNT - 1];
    expect(trailStart.nx).toBeCloseTo(0.6243, 1);
    expect(trailStart.ny).toBeCloseTo(0.7188, 1);
    expect(trailStart.size).toBeGreaterThan(trailEnd.size);

    const wrapSample = particles[SEARCH_TRAIL_PARTICLE_COUNT + 50];
    expect(wrapSample.size).toBeGreaterThanOrEqual(1.3);
    expect(wrapSample.size).toBeLessThanOrEqual(2.6);
  });
});
