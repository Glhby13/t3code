import type { CSSProperties } from "react";
import type {
  ClientSettings,
  SidebarColorChoice,
  SidebarHeaderAnimation,
  SidebarHeaderStyle,
} from "@t3tools/contracts/settings";
import designLabPalettes from "./sidebarDesignPalettes.json";

export const SIDEBAR_PALETTES = designLabPalettes;

function readLegacySidebarPreset(themeId: string | null | undefined) {
  const match =
    /^cp77-(.+)-(hud|chamfer)-(none|cursor-blink|hazard-scroll|dual-rail|hard-scan)$/.exec(
      themeId ?? "",
    );
  if (match === null) return null;
  const palette = SIDEBAR_PALETTES.find(({ id }) => id === `cp77-${match[1]}`);
  if (!palette) return null;
  return {
    paletteId: palette.id,
    style: match[2] as SidebarHeaderStyle,
    animation: match[3] as SidebarHeaderAnimation,
  };
}

export function sidebarPaletteId(themeId: string): string {
  return readLegacySidebarPreset(themeId)?.paletteId ?? themeId;
}

export function isSidebarPalette(themeId: string): boolean {
  const paletteId = sidebarPaletteId(themeId);
  return SIDEBAR_PALETTES.some(({ id }) => id === paletteId);
}

export function hydrateSidebarDecoration(
  settings: ClientSettings,
  themeId: string | null | undefined,
): ClientSettings {
  const preset = readLegacySidebarPreset(themeId);
  if (
    preset === null ||
    (settings.sidebarHeaderStyle !== null && settings.sidebarHeaderAnimation !== null)
  ) {
    return settings;
  }
  return {
    ...settings,
    sidebarHeaderStyle: settings.sidebarHeaderStyle ?? preset.style,
    sidebarHeaderAnimation: settings.sidebarHeaderAnimation ?? preset.animation,
  };
}

export type SidebarColorPair = Readonly<{ primary: string; secondary: string }>;

export function sidebarPaletteColors(paletteId: string): SidebarColorPair | undefined {
  const palette = SIDEBAR_PALETTES.find(({ id }) => id === paletteId);
  return palette && { primary: palette.accent, secondary: palette.secondary };
}

export function resolveSidebarColors(
  choice: SidebarColorChoice | null,
  themeColors: SidebarColorPair,
): SidebarColorPair {
  if (choice === null) return themeColors;
  if (choice.source === "custom") return choice;
  return sidebarPaletteColors(choice.paletteId) ?? themeColors;
}

export function sidebarDecorationStyle(
  frame: SidebarColorPair,
  animation: SidebarColorPair,
): CSSProperties {
  // The wordmark sits on the primary plate. Choose the ink with higher WCAG contrast.
  const linearChannel = (offset: number) => {
    const channel = Number.parseInt(frame.primary.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  };
  const luminance =
    0.2126 * linearChannel(1) + 0.7152 * linearChannel(3) + 0.0722 * linearChannel(5);
  return {
    "--t3-frame-primary": frame.primary,
    "--t3-frame-secondary": frame.secondary,
    "--t3-frame-ink": luminance > 0.179 ? "#000000" : "#ffffff",
    "--t3-header-primary": animation.primary,
    "--t3-header-secondary": animation.secondary,
  } as CSSProperties;
}
