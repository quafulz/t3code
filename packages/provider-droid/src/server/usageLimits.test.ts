import { describe, expect, it } from "@effect/vitest";

import {
  DROID_LIMIT_WINDOW_IDS,
  extractTrustedFolderCandidates,
  hasDroidTrustOrStartupPrompt,
  parseDroidLimitsOutput,
  parseDroidResetDurationMs,
} from "./usageLimits.ts";

const CHECKED_AT = "2026-04-15T10:00:00.000Z";

const CHINESE_STANDARD_OUTPUT = [
  "\u001b[2J\u001b[1;1H╭──────────────────────────────────────────────╮",
  "│  ◉ Standard    ○ Droid Core                 │",
  "│                                              │",
  "│  5 小时   14%  ██████░░░░░░░░   ↻ 3h 41min   │",
  "│  每周     32%  ██████████░░░░   ↻ 2 days     │",
  "│  每月     68%  ████████████░░   ↻ 1 day      │",
  "╰──────────────────────────────────────────────╯",
].join("\n");

const CHINESE_CORE_OUTPUT = [
  "\u001b[2J\u001b[1;1H╭──────────────────────────────────────────────╮",
  "│  ○ Standard    ◉ Droid Core                 │",
  "│                                              │",
  "│  5 小时    0%  ░░░░░░░░░░░░░░   使用 Droid 开始 │",
  "│  每周      5%  ██░░░░░░░░░░░░   ↻ 1 day      │",
  "│  每月     12%  ████░░░░░░░░░░   ↻ 2 days     │",
  "╰──────────────────────────────────────────────╯",
].join("\n");

const ENGLISH_STANDARD_OUTPUT = [
  "◉ Standard   ○ Droid Core",
  "5h       25%   Resets in 2h 15m",
  "Weekly   40%   Resets in 3 days",
  "Monthly  75%   Resets in 12 days",
].join("\n");

const ENGLISH_CORE_OUTPUT = [
  "○ Standard   ◉ Droid Core",
  "5 hours  10%   ↻ 45min",
  "7 days   20%   ↻ 4 days",
  "30 days  30%   ↻ 15 days",
].join("\n");

describe("parseDroidResetDurationMs", () => {
  it("parses compound and singular/plural reset countdowns", () => {
    expect(parseDroidResetDurationMs("↻ 3h 41min")).toBe((3 * 60 + 41) * 60 * 1000);
    expect(parseDroidResetDurationMs("↻ 1 day")).toBe(24 * 60 * 60 * 1000);
    expect(parseDroidResetDurationMs("↻ 2 days")).toBe(2 * 24 * 60 * 60 * 1000);
    expect(parseDroidResetDurationMs("Resets in 45m")).toBe(45 * 60 * 1000);
  });

  it("returns null for non-duration placeholders and empty text", () => {
    expect(parseDroidResetDurationMs("使用 Droid 开始")).toBeNull();
    expect(parseDroidResetDurationMs("")).toBeNull();
    expect(parseDroidResetDurationMs("   ")).toBeNull();
    expect(parseDroidResetDurationMs("↻ 0 min")).toBeNull();
  });
});

describe("parseDroidLimitsOutput", () => {
  it("parses Chinese Standard and Droid Core tabs with ANSI escape sequences", () => {
    const result = parseDroidLimitsOutput(CHINESE_STANDARD_OUTPUT, CHINESE_CORE_OUTPUT, CHECKED_AT);
    expect(result.unavailable).toBeUndefined();
    expect(result.windows).toHaveLength(6);

    const byId = new Map(result.windows.map((w) => [w.id, w]));
    expect(byId.get(DROID_LIMIT_WINDOW_IDS.standardSession)).toEqual({
      id: "standard-session",
      kind: "session",
      label: "Standard · 5h",
      windowDurationMins: 300,
      usedPercent: 14,
      resetsAt: "2026-04-15T13:41:00.000Z",
    });
    expect(byId.get(DROID_LIMIT_WINDOW_IDS.standardWeekly)).toEqual({
      id: "standard-weekly",
      kind: "weekly",
      label: "Standard · Weekly",
      windowDurationMins: 10080,
      usedPercent: 32,
      resetsAt: "2026-04-17T10:00:00.000Z",
    });
    expect(byId.get(DROID_LIMIT_WINDOW_IDS.standardMonthly)).toEqual({
      id: "standard-monthly",
      kind: "monthly",
      label: "Standard · Monthly",
      windowDurationMins: 43200,
      usedPercent: 68,
      resetsAt: "2026-04-16T10:00:00.000Z",
    });
    expect(byId.get(DROID_LIMIT_WINDOW_IDS.coreSession)).toEqual({
      id: "core-session",
      kind: "other",
      label: "Droid Core · 5h",
      windowDurationMins: 300,
      usedPercent: 0,
    });
    expect(byId.get(DROID_LIMIT_WINDOW_IDS.coreWeekly)?.usedPercent).toBe(5);
    expect(byId.get(DROID_LIMIT_WINDOW_IDS.coreMonthly)?.usedPercent).toBe(12);
  });

  it("parses English labels for both tabs", () => {
    const result = parseDroidLimitsOutput(ENGLISH_STANDARD_OUTPUT, ENGLISH_CORE_OUTPUT, CHECKED_AT);
    expect(result.unavailable).toBeUndefined();
    expect(result.windows.map((w) => [w.id, w.usedPercent])).toEqual([
      ["standard-session", 25],
      ["standard-weekly", 40],
      ["standard-monthly", 75],
      ["core-monthly", 30],
      ["core-session", 10],
      ["core-weekly", 20],
    ]);
  });

  it("fails closed when a trust or login prompt appears", () => {
    const trustOutput = `${CHINESE_STANDARD_OUTPUT}\n是否信任此文件夹？ (y/n)`;
    expect(hasDroidTrustOrStartupPrompt(trustOutput)).toBe(true);
    expect(hasDroidTrustOrStartupPrompt("Do you trust this folder?")).toBe(true);

    const result = parseDroidLimitsOutput(trustOutput, CHINESE_CORE_OUTPUT, CHECKED_AT);
    expect(result.unavailable?.reason).toBe("probeFailed");
    expect(result.windows).toEqual([]);
  });

  it("fails closed when rows are missing, active tab mismatches, or output is garbage", () => {
    const missingMonthly = "◉ Standard\n5 小时 10% ↻ 1h\n每周 20% ↻ 1 day";
    expect(
      parseDroidLimitsOutput(missingMonthly, CHINESE_CORE_OUTPUT, CHECKED_AT).unavailable?.reason,
    ).toBe("probeFailed");
    expect(
      parseDroidLimitsOutput(CHINESE_CORE_OUTPUT, CHINESE_CORE_OUTPUT, CHECKED_AT).unavailable
        ?.reason,
    ).toBe("probeFailed");
    expect(
      parseDroidLimitsOutput("not a limits table", "also garbage", CHECKED_AT).unavailable?.reason,
    ).toBe("probeFailed");
    expect(
      parseDroidLimitsOutput(CHINESE_STANDARD_OUTPUT, CHINESE_CORE_OUTPUT, "bad-date").unavailable
        ?.reason,
    ).toBe("probeFailed");
  });
});

describe("extractTrustedFolderCandidates", () => {
  it("supports both ~/.factory/settings.json object-map and array trustedFolders shapes", () => {
    expect(
      extractTrustedFolderCandidates({
        "/Users/dev/project-a": { trustedAt: "2026-07-09T06:42:13.263Z" },
        "/Users/dev/project-b": { trustedAt: "2026-07-10T06:42:13.263Z" },
      }),
    ).toEqual(["/Users/dev/project-a", "/Users/dev/project-b"]);

    expect(extractTrustedFolderCandidates(["/Users/dev/a", { path: "/Users/dev/b" }, ""])).toEqual([
      "/Users/dev/a",
      "/Users/dev/b",
    ]);

    expect(extractTrustedFolderCandidates(undefined)).toEqual([]);
  });
});
