import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { DroidSettings } from "./settings.ts";

// Geometric Factory Droid emblem: rounded tile with carved stylized F-droid visor bars.
const TILE = "M5 1H19A4 4 0 0 1 23 5V19A4 4 0 0 1 19 23H5A4 4 0 0 1 1 19V5A4 4 0 0 1 5 1Z";
const TOP_BAR = "M7 6.5H17V9.5H10.5V11.25H15.5V14H10.5V17.5H7V6.5Z";
const NODE_DOT = "M15 15.25A1.75 1.75 0 1 1 18.5 15.25A1.75 1.75 0 1 1 15 15.25Z";
const white = { light: "#FFFFFF", dark: "#FFFFFF" };

export const droidClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("droid"),
  label: "Factory Droid",
  featured: true,
  settingsSchema: DroidSettings,
  environmentFields: [
    {
      name: "FACTORY_API_KEY",
      label: "Factory API key",
      description: "Optional. Signs in without interactive `droid` login.",
      placeholder: "Paste API key",
      sensitive: true,
    },
  ],
  icon: {
    viewBox: "0 0 24 24",
    fill: { light: "#EF6F2E", dark: "#EF6F2E" },
    paths: [
      { d: `${TILE}${TOP_BAR}${NODE_DOT}`, fillRule: "evenodd" },
      { d: TOP_BAR, fill: white },
      { d: NODE_DOT, fill: white },
    ],
  },
});
