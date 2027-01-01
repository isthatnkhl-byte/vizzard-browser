export interface VizzardThemeTokens {
  theme: "dark" | "light";
  accent: string;
  activeHex: string;
  secondaryHex: string;
  chromeHex: string;
  surfaceHex: string;
  rgb: string;
  srgb: string;
  borderDefault: string;
}

const PRESET_PRIMARY_HEX: Record<string, string> = {
  violet: "#8b5cf6",
  cobalt: "#3b82f6",
  emerald: "#10b981",
  indigo: "#6366f1",
  amber: "#f59e0b",
  rose: "#ec4899",
  teal: "#14b8a6",
  crimson: "#e11d48",
  slate: "#64748b",
  sage: "#65a30d",
  lavender: "#a78bfa",
  copper: "#c2410c",
  aurora: "#8b5cf6",
};

function mixChannel(a: number, target: number, t: number): number {
  return Math.max(0, Math.min(255, Math.round(a * (1 - t) + target * t)));
}

function toHex(r: number, g: number, b: number): string {
  return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;
}

/**
 * Single source of truth for Vizzard's matte paper-shade chrome & accent tokens.
 * Shared across the Electron main process (`BrowserWindow({ backgroundColor })`),
 * the synchronous `index.html` `<head>` bootstrap, and React's live CSS sync
 * so cold startup has zero Win32-to-DOM color flash.
 */
export function computeVizzardThemeTokens(input: {
  theme?: "dark" | "light";
  accentPreset?: string;
  customAccentHex?: string;
  isIncognito?: boolean;
}): VizzardThemeTokens {
  const theme: "dark" | "light" = input.isIncognito
    ? "dark"
    : input.theme === "light"
      ? "light"
      : "dark";
  const accent = input.accentPreset || "violet";
  const fallbackHex = PRESET_PRIMARY_HEX[accent] ?? PRESET_PRIMARY_HEX.violet!;
  const activeHex =
    typeof input.customAccentHex === "string" && /^#[0-9a-fA-F]{6}$/.test(input.customAccentHex)
      ? input.customAccentHex.toLowerCase()
      : fallbackHex;

  const r = parseInt(activeHex.slice(1, 3), 16);
  const g = parseInt(activeHex.slice(3, 5), 16);
  const b = parseInt(activeHex.slice(5, 7), 16);

  const secondaryHex = toHex(
    mixChannel(r, 255, 0.28),
    mixChannel(g, 255, 0.28),
    mixChannel(b, 255, 0.28),
  );
  const sr = parseInt(secondaryHex.slice(1, 3), 16);
  const sg = parseInt(secondaryHex.slice(3, 5), 16);
  const sb = parseInt(secondaryHex.slice(5, 7), 16);

  const isLight = theme === "light";
  const chromeHex = input.isIncognito
    ? "#13151a"
    : isLight
      ? toHex(mixChannel(244, r, 0.045), mixChannel(243, g, 0.045), mixChannel(239, b, 0.045))
      : toHex(mixChannel(19, r, 0.065), mixChannel(19, g, 0.065), mixChannel(22, b, 0.065));
  const surfaceHex = input.isIncognito
    ? "#1a1d24"
    : isLight
      ? "#ffffff"
      : toHex(mixChannel(26, r, 0.075), mixChannel(26, g, 0.075), mixChannel(30, b, 0.075));

  return {
    theme,
    accent,
    activeHex,
    secondaryHex,
    chromeHex,
    surfaceHex,
    rgb: `${r}, ${g}, ${b}`,
    srgb: `${sr}, ${sg}, ${sb}`,
    borderDefault: `rgba(${r}, ${g}, ${b}, ${isLight ? 0.36 : 0.32})`,
  };
}
