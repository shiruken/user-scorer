import { describe, expect, it, vi } from "vitest";
import { MAX_ITEMS, MIN_NUM_COMMENTS } from "./constants.js";
import { DEFAULT_APP_SETTINGS, getAppSettings, parseIgnoredMods, settings } from "./settings.js";
import type { Devvit, SettingsClient, SettingsFormField } from "@devvit/public-api";
import type { AppSettings } from "./types.js";

type NamedFormField = Extract<SettingsFormField, { name: string }>;

function flattenNamedFields(fields: SettingsFormField[]): NamedFormField[] {
  return fields.flatMap((field) =>
    field.type === "group" ? flattenNamedFields(field.fields) : [field]
  );
}

function findNamedField(name: string): NamedFormField | undefined {
  return flattenNamedFields(settings).find((field) => field.name === name);
}

describe("settings", () => {
  it("defines the expected configuration fields and defaults", () => {
    expect(settings).toHaveLength(5);
    expect(settings.map((field) => field.label)).toEqual([
      `Number of Comments [${MIN_NUM_COMMENTS}-${MAX_ITEMS}]`,
      "Comment Reporting",
      "Comment Filtering",
      "Comment Removal",
      "Ignored Moderators",
    ]);

    const numComments = findNamedField("numComments");
    expect(numComments).toBeDefined();
    expect(numComments?.type).toBe("number");
    expect(numComments?.defaultValue).toBe(10);

    const reportComments = findNamedField("reportComments");
    expect(reportComments).toBeDefined();
    expect(reportComments?.type).toBe("boolean");
    expect(reportComments?.defaultValue).toBe(true);

    const reportThreshold = findNamedField("reportThreshold");
    expect(reportThreshold).toBeDefined();
    expect(reportThreshold?.type).toBe("number");
    expect(reportThreshold?.defaultValue).toBe(0.4);

    const filterComments = findNamedField("filterComments");
    expect(filterComments).toBeDefined();
    expect(filterComments?.type).toBe("boolean");
    expect(filterComments?.defaultValue).toBe(false);

    const filterThreshold = findNamedField("filterThreshold");
    expect(filterThreshold).toBeDefined();
    expect(filterThreshold?.type).toBe("number");
    expect(filterThreshold?.defaultValue).toBe(0.5);

    const removeComments = findNamedField("removeComments");
    expect(removeComments).toBeDefined();
    expect(removeComments?.type).toBe("boolean");
    expect(removeComments?.defaultValue).toBe(false);

    const removeThreshold = findNamedField("removeThreshold");
    expect(removeThreshold).toBeDefined();
    expect(removeThreshold?.type).toBe("number");
    expect(removeThreshold?.defaultValue).toBe(0.6);

    const ignoredMods = findNamedField("ignoredMods");
    expect(ignoredMods).toBeDefined();
    expect(ignoredMods?.type).toBe("string");
    expect(ignoredMods?.defaultValue).toBe("");
  });

  describe("validateNumComments", () => {
    const field = findNamedField("numComments");
    const validator = field && "onValidate" in field ? field.onValidate : undefined;
    const dummyContext = {} as Devvit.Context;

    it("rejects undefined values", () => {
      expect(validator?.({ value: undefined } as never, dummyContext)).toBe("Required");
    });

    it("rejects non-integer values", () => {
      expect(validator?.({ value: 5.5 } as never, dummyContext)).toBe(
        `Must be a positive integer greater than or equal to ${MIN_NUM_COMMENTS}`
      );
      expect(validator?.({ value: Number.NaN } as never, dummyContext)).toBe(
        `Must be a positive integer greater than or equal to ${MIN_NUM_COMMENTS}`
      );
    });

    it("rejects integers below MIN_NUM_COMMENTS", () => {
      expect(validator?.({ value: 0 } as never, dummyContext)).toBe(
        `Must be greater than or equal to ${MIN_NUM_COMMENTS}`
      );
      expect(validator?.({ value: MIN_NUM_COMMENTS - 1 } as never, dummyContext)).toBe(
        `Must be greater than or equal to ${MIN_NUM_COMMENTS}`
      );
      expect(validator?.({ value: -5 } as never, dummyContext)).toBe(
        `Must be greater than or equal to ${MIN_NUM_COMMENTS}`
      );
    });

    it("rejects integers above MAX_ITEMS", () => {
      expect(validator?.({ value: MAX_ITEMS + 1 } as never, dummyContext)).toBe(
        `Must be less than or equal to ${MAX_ITEMS}`
      );
    });

    it("accepts integers within [MIN_NUM_COMMENTS, MAX_ITEMS]", () => {
      expect(validator?.({ value: MIN_NUM_COMMENTS } as never, dummyContext)).toBeUndefined();
      expect(validator?.({ value: 10 } as never, dummyContext)).toBeUndefined();
      expect(validator?.({ value: MAX_ITEMS } as never, dummyContext)).toBeUndefined();
    });
  });

  describe("validateThreshold", () => {
    const dummyContext = {} as Devvit.Context;

    for (const fieldName of ["reportThreshold", "filterThreshold", "removeThreshold"] as const) {
      describe(fieldName, () => {
        const field = findNamedField(fieldName);
        const validator = field && "onValidate" in field ? field.onValidate : undefined;

        it("rejects undefined and NaN values", () => {
          expect(validator?.({ value: undefined } as never, dummyContext)).toBe(
            "Required. Use toggle above to disable."
          );
          expect(validator?.({ value: Number.NaN } as never, dummyContext)).toBe(
            "Required. Use toggle above to disable."
          );
        });

        it("rejects values less than 0", () => {
          expect(validator?.({ value: -0.01 } as never, dummyContext)).toBe(
            "Must be greater than or equal to 0"
          );
          expect(validator?.({ value: -1 } as never, dummyContext)).toBe(
            "Must be greater than or equal to 0"
          );
        });

        it("rejects values greater than 1", () => {
          expect(validator?.({ value: 1.01 } as never, dummyContext)).toBe(
            "Must be less than or equal to 1"
          );
          expect(validator?.({ value: 2 } as never, dummyContext)).toBe(
            "Must be less than or equal to 1"
          );
        });

        it("accepts values within [0, 1]", () => {
          expect(validator?.({ value: 0 } as never, dummyContext)).toBeUndefined();
          expect(validator?.({ value: 0.4 } as never, dummyContext)).toBeUndefined();
          expect(validator?.({ value: 0.6 } as never, dummyContext)).toBeUndefined();
          expect(validator?.({ value: 1 } as never, dummyContext)).toBeUndefined();
        });
      });
    }
  });

  describe("parseIgnoredMods", () => {
    it("returns an empty set for undefined, empty, or whitespace-only input", () => {
      expect(parseIgnoredMods(undefined)).toEqual(new Set());
      expect(parseIgnoredMods("")).toEqual(new Set());
      expect(parseIgnoredMods(" ,  , ")).toEqual(new Set());
    });

    it("strips u/ and /u/ prefixes, trims whitespace, lowercases, and filters empties", () => {
      expect(parseIgnoredMods(" u/AutoModerator , /u/BotMod, ModThree , ")).toEqual(
        new Set(["automoderator", "botmod", "modthree"])
      );
    });
  });

  describe("getAppSettings", () => {
    it("reads and returns all app settings from SettingsClient", async () => {
      const expected: AppSettings = {
        numComments: 15,
        reportComments: true,
        reportThreshold: 0.3,
        filterComments: true,
        filterThreshold: 0.5,
        removeComments: true,
        removeThreshold: 0.7,
        ignoredMods: "AutoModerator",
      };
      const getAll = vi.fn().mockResolvedValue(expected);
      const settingsClient = { getAll } as unknown as SettingsClient;

      const result = await getAppSettings(settingsClient);

      expect(getAll).toHaveBeenCalledTimes(1);
      expect(result).toEqual(expected);
    });

    it("falls back to DEFAULT_APP_SETTINGS for missing keys", async () => {
      const getAll = vi.fn().mockResolvedValue({});
      const settingsClient = { getAll } as unknown as SettingsClient;

      const result = await getAppSettings(settingsClient);

      expect(result).toEqual(DEFAULT_APP_SETTINGS);
    });

    it("falls back to defaults for out-of-range or invalid stored numeric settings", async () => {
      const getAll = vi.fn().mockResolvedValue({
        numComments: 0,
        reportComments: true,
        reportThreshold: -0.5,
        filterComments: true,
        filterThreshold: Number.NaN,
        removeComments: true,
        removeThreshold: 1.5,
        ignoredMods: "mod1",
      });
      const settingsClient = { getAll } as unknown as SettingsClient;

      const result = await getAppSettings(settingsClient);

      expect(result).toEqual({
        numComments: DEFAULT_APP_SETTINGS.numComments,
        reportComments: true,
        reportThreshold: DEFAULT_APP_SETTINGS.reportThreshold,
        filterComments: true,
        filterThreshold: DEFAULT_APP_SETTINGS.filterThreshold,
        removeComments: true,
        removeThreshold: DEFAULT_APP_SETTINGS.removeThreshold,
        ignoredMods: "mod1",
      });
    });
  });
});
