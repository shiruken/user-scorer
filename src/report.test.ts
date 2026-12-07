import { describe, expect, it } from "vitest";
import { HISTOGRAM_MAX_BAR_LENGTH } from "./constants.js";
import { buildReportMarkdown } from "./report.js";
import { DEFAULT_APP_SETTINGS } from "./settings.js";
import type { AppSettings, Histogram } from "./types.js";

function makeHistogram(counts: number[], overrides: Partial<Histogram> = {}): Histogram {
  const labels = [
    "      x =-1.0",
    "      x = 0.0",
    "0.0 < x ≤ 0.1",
    "0.1 < x ≤ 0.2",
    "0.2 < x ≤ 0.3",
    "0.3 < x ≤ 0.4",
    "0.4 < x ≤ 0.5",
    "0.5 < x ≤ 0.6",
    "0.6 < x ≤ 0.7",
    "0.7 < x ≤ 0.8",
    "0.8 < x ≤ 0.9",
    "0.9 < x < 1.0",
    "      x = 1.0",
  ];
  const bins = labels.map((label, i) => ({ label, count: counts[i] ?? 0 }));
  const count = bins.reduce((a, b) => a + b.count, 0);
  const count_scored = count - bins[0].count;
  return {
    count,
    count_scored,
    bins,
    is_complete: true,
    mean: 0,
    median: 0,
    ...overrides,
  };
}

describe("report", () => {
  describe("buildReportMarkdown", () => {
    it("renders 1:1 bars, percentages, stats, and enabled settings", () => {
      const counts = [1, 1, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 1];
      const histogram = makeHistogram(counts, { mean: 0.56666, median: 0.5 });
      const settings: AppSettings = {
        ...DEFAULT_APP_SETTINGS,
        reportComments: true,
        reportThreshold: 0.4,
        filterComments: true,
        filterThreshold: 0.5,
        removeComments: true,
        removeThreshold: 0.8,
        ignoredMods: " AutoModerator ",
      };

      const body = buildReportMarkdown(histogram, settings, "testsub", "mod1");

      expect(body).toContain("* Tracked Users: 5\n");
      expect(body).toContain("* Unscored Users: 1 (20.0%)\n");
      expect(body).toContain("* Scored Users: 4 (80.0%)\n");
      expect(body).toContain("  * Zero Score (0.0): 1 (25.0% of scored)\n");
      expect(body).toContain("  * Nonzero Score (> 0.0): 3 (75.0% of scored)\n");
      expect(body).toContain("x = 0.0 | -- Not Shown -- (1)");
      expect(body).toContain("0.1 < x ≤ 0.2 |█ (1)");
      expect(body).toContain("x = 1.0 |█ (1)");
      expect(body).toContain("* Mean Score (excluding 0.0): 0.567\n");
      expect(body).toContain("* Median Score (excluding 0.0): 0.5\n\n**Settings**");
      expect(body).toContain("* Comment Reporting: Enabled (0.4 threshold)");
      expect(body).toContain("* Comment Filtering: Enabled (0.5 threshold)");
      expect(body).toContain("* Comment Removal: Enabled (0.8 threshold)");
      expect(body).toContain("* Ignored Moderators: AutoModerator\n");
      expect(body).toContain("https://developers.reddit.com/r/testsub/apps/user-scorer");
      expect(body).toContain("Report requested by u/mod1.");
    });

    it("renders proportional bars, sliver for tiny nonzero bins, incomplete warning, and 'None' for whitespace ignoredMods", () => {
      const peak = HISTOGRAM_MAX_BAR_LENGTH * 4;
      const half = HISTOGRAM_MAX_BAR_LENGTH * 2;
      const counts = [0, 0, 0, 0, 0, 0, half, 0, 0, 0, 0, 1, peak];
      const histogram = makeHistogram(counts, {
        is_complete: false,
        mean: 0.8333,
        median: 1.0,
      });
      const settings: AppSettings = {
        ...DEFAULT_APP_SETTINGS,
        reportComments: false,
        filterComments: false,
        removeComments: false,
        ignoredMods: "  ,  ",
      };

      const body = buildReportMarkdown(histogram, settings, "testsub", "mod1");

      expect(body).toContain("(**Warning! Failed to process all users**)");
      expect(body).toContain(`x = 1.0 |${"█".repeat(HISTOGRAM_MAX_BAR_LENGTH)} (${peak})`);
      expect(body).toContain(`0.4 < x ≤ 0.5 |${"█".repeat(HISTOGRAM_MAX_BAR_LENGTH / 2)} (${half})`);
      expect(body).toContain("0.9 < x < 1.0 |▏ (1)");
      expect(body).toContain("0.0 < x ≤ 0.1 | (0)");
      expect(body).toContain("* Comment Reporting: Disabled");
      expect(body).toContain("* Comment Filtering: Disabled");
      expect(body).toContain("* Comment Removal: Disabled");
      expect(body).toContain("* Ignored Moderators: None\n");
    });

    it("renders distinct empty-chart text for all-unscored vs all-zero scored users", () => {
      const unscoredOnly = makeHistogram([10]);
      const bodyUnscored = buildReportMarkdown(unscoredOnly, DEFAULT_APP_SETTINGS, "testsub", "mod1");
      expect(bodyUnscored).toContain("* Unscored Users: 10 (100.0%)\n");
      expect(bodyUnscored).toContain("* Scored Users: 0 (0.0%)\n");
      expect(bodyUnscored).not.toContain("Zero Score (0.0)");
      expect(bodyUnscored).toContain("    No scored users\n\n**Settings**");
      expect(bodyUnscored).not.toContain("* Mean Score");

      const zeroOnly = makeHistogram([2, 8]);
      const bodyZero = buildReportMarkdown(zeroOnly, DEFAULT_APP_SETTINGS, "testsub", "mod1");
      expect(bodyZero).toContain("  * Zero Score (0.0): 8 (100.0% of scored)\n");
      expect(bodyZero).toContain("  * Nonzero Score (> 0.0): 0 (0.0% of scored)\n");
      expect(bodyZero).toContain("    All scored users have a 0.0 score\n\n**Settings**");
      expect(bodyZero).not.toContain("* Mean Score");
    });
  });
});
