import type {
  SidebarColorChoice,
  SidebarHeaderAnimation,
  SidebarHeaderStyle,
} from "@t3tools/contracts/settings";
import { T, useGT } from "gt-react";

import {
  resolveSidebarColors,
  SIDEBAR_PALETTES,
  sidebarDecorationStyle,
  type SidebarColorPair,
} from "../../sidebarDesign";
import "../../sidebar-decoration.css";
import { T3Wordmark } from "../T3Wordmark";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

export function SidebarColorControls({
  label,
  choice,
  themeColors,
  disabled,
  secondaryDisabled,
  onChange,
}: {
  label: string;
  choice: SidebarColorChoice | null;
  themeColors: SidebarColorPair;
  disabled: boolean;
  secondaryDisabled: boolean;
  onChange: (choice: SidebarColorChoice | null) => void;
}) {
  const gt = useGT();
  const colors = resolveSidebarColors(choice, themeColors);
  const palette =
    choice?.source === "palette"
      ? SIDEBAR_PALETTES.find(({ id }) => id === choice.paletteId)
      : undefined;
  const source = choice?.source === "custom" ? "custom" : (palette?.id ?? "theme");
  return (
    <div className="flex w-full flex-wrap items-center gap-2">
      <Select
        disabled={disabled}
        value={source}
        onValueChange={(next) => {
          if (next === null) return;
          if (next === "theme") onChange(null);
          else if (next === "custom") onChange({ ...colors, source: "custom" });
          else onChange({ source: "palette", paletteId: next });
        }}
      >
        <SelectTrigger
          aria-label={gt("{label} source", { label })}
          size="sm"
          className="min-w-36 flex-1"
        >
          <SelectValue>
            {palette?.name ?? (source === "custom" ? gt("Custom colors") : gt("Match theme"))}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup align="end" alignItemWithTrigger={false}>
          <SelectItem value="theme">
            <T>Match theme</T>
          </SelectItem>
          <SelectItem value="custom">
            <T>Custom colors</T>
          </SelectItem>
          {SIDEBAR_PALETTES.map(({ id, name }) => (
            <SelectItem key={id} value={id}>
              {name}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      <div className="flex gap-1.5">
        {(["primary", "secondary"] as const).map((key) => (
          <label
            key={key}
            className="flex items-center gap-1 rounded-md border border-border bg-background px-1.5 py-0.5 font-mono text-xs focus-within:ring-2 focus-within:ring-ring focus-within:ring-inset has-[:disabled]:opacity-50"
          >
            <input
              aria-label={
                key === "primary"
                  ? gt("{label} primary", { label })
                  : gt("{label} secondary", { label })
              }
              className="size-6 cursor-pointer rounded-sm disabled:cursor-default"
              disabled={disabled || (key === "secondary" && secondaryDisabled)}
              type="color"
              value={colors[key]}
              onChange={(event) =>
                onChange({ ...colors, source: "custom", [key]: event.currentTarget.value })
              }
            />
            <span aria-hidden="true">{colors[key].toUpperCase()}</span>
          </label>
        ))}
      </div>
    </div>
  );
}

export function SidebarColorPreview({
  style,
  animation,
  frameColors,
  animationColors,
}: {
  style: SidebarHeaderStyle;
  animation: SidebarHeaderAnimation;
  frameColors: SidebarColorPair;
  animationColors: SidebarColorPair;
}) {
  const gt = useGT();
  return (
    <div
      aria-label={gt("Live sidebar header preview")}
      role="img"
      className="border-b border-border/60 bg-background/50 px-4 py-3"
    >
      <div
        data-slot="sidebar-color-preview"
        data-sidebar-header-style={style}
        className="relative isolate mx-auto flex h-[var(--workspace-topbar-height)] max-w-xs items-center bg-sidebar px-4 text-sidebar-foreground"
        style={sidebarDecorationStyle(frameColors, animationColors)}
      >
        {animation !== "none" && (
          <div data-slot="t3-sidebar-motion" data-animation={animation} aria-hidden="true">
            <span />
            <span />
          </div>
        )}
        <div
          aria-hidden="true"
          data-sidebar-frame-ink=""
          className="relative z-10 flex h-full items-center gap-1 text-sm font-medium"
        >
          <T3Wordmark className="h-[1cap] w-auto" />{" "}
          <span>
            <T>Code</T>
          </span>
        </div>
      </div>
    </div>
  );
}
