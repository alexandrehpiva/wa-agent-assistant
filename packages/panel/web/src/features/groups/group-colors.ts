import { PANEL_GROUP_COLORS, type PanelGroupColor } from "@wa-agent/contracts";
import { t } from "../../i18n/pt-BR.js";

/** The palette of the contract, in its order. The stylesheet gives each name its colors (`[data-color]`). */
export const GROUP_COLORS: readonly PanelGroupColor[] = PANEL_GROUP_COLORS;

export const colorName = (color: PanelGroupColor): string => t.organization.colors[color];

export const isGroupColor = (value: string): value is PanelGroupColor =>
  GROUP_COLORS.includes(value as PanelGroupColor);
