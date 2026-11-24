import { Schema } from "effect";
import { ClientSettingsPatch, ClientSettingsSchema } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  hydrateSidebarDecoration,
  resolveSidebarColors,
  sidebarDecorationStyle,
} from "./sidebarDesign";

const decodeSettings = Schema.decodeUnknownSync(ClientSettingsSchema);
const decodePatch = Schema.decodeUnknownSync(ClientSettingsPatch);

describe("sidebar color settings", () => {
  it("defaults previous installations to match theme and keeps combined M39 choices", () => {
    const settings = hydrateSidebarDecoration(decodeSettings({}), "cp77-nightcity-hud-dual-rail");
    expect(settings.sidebarHeaderStyle).toBe("hud");
    expect(settings.sidebarHeaderAnimation).toBe("dual-rail");
    expect(settings.sidebarFrameColors).toBeNull();
    expect(settings.sidebarAnimationColors).toBeNull();
  });

  it("accepts independent color sources and rejects unsafe or incomplete inputs", () => {
    const sidebarFrameColors = { source: "palette", paletteId: "cp77-lucy" };
    const sidebarAnimationColors = { source: "custom", primary: "#FF33CC", secondary: "#0011AA" };
    expect(decodePatch({ sidebarFrameColors, sidebarAnimationColors })).toEqual({
      sidebarFrameColors,
      sidebarAnimationColors,
    });
    expect(() =>
      decodePatch({ sidebarFrameColors: { ...sidebarFrameColors, paletteId: "url()" } }),
    ).toThrow();
    expect(() =>
      decodePatch({ sidebarAnimationColors: { ...sidebarAnimationColors, primary: "url()" } }),
    ).toThrow();
    expect(() =>
      decodePatch({ sidebarAnimationColors: { source: "custom", primary: "#112233" } }),
    ).toThrow();
  });

  it("falls back to the active theme for an unavailable palette and keeps the plate ink legible", () => {
    const theme = { primary: "#000001", secondary: "#abcdef" };
    const animation = { primary: "#ffff00", secondary: "#112233" };
    expect(resolveSidebarColors({ source: "palette", paletteId: "cp77-missing" }, theme)).toBe(
      theme,
    );
    expect(sidebarDecorationStyle(theme, animation)).toMatchObject({
      "--t3-frame-primary": theme.primary,
      "--t3-frame-ink": "#ffffff",
      "--t3-header-primary": animation.primary,
    });
    expect(sidebarDecorationStyle(animation, theme)).toMatchObject({ "--t3-frame-ink": "#000000" });
  });
});
