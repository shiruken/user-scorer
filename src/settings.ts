import { SettingsClient, SettingsFormField, SettingsFormFieldValidatorEvent } from '@devvit/public-api';
import { MAX_ITEMS, MIN_NUM_COMMENTS } from './constants.js';
import { AppSettings } from './types.js';

export const settings: SettingsFormField[] = [
  {
    type: "number",
    name: "numComments",
    label: `Number of Comments [${MIN_NUM_COMMENTS}-${MAX_ITEMS}]`,
    helpText: "The maximum number of recent comments from a user to consider when calculating their User Score",
    defaultValue: 10,
    onValidate: validateNumComments,
  },
  {
    type: 'group',
    label: 'Comment Reporting',
    fields: [
      {
        type: 'boolean',
        name: 'reportComments',
        label: 'Enable Reporting',
        helpText: 'Report comments that meet the Report Threshold for moderator review (ignored if Comment Filtering or Comment Removal also triggers)',
        defaultValue: true,
      },
      {
        type: "number",
        name: "reportThreshold",
        label: "Report Threshold [0-1]",
        helpText: `Report comments from users with a User Score greater than or equal ` +
                  `to this value (should be less than the Filter and Remove Thresholds)`,
        defaultValue: 0.4,
        onValidate: validateThreshold,
      },
    ],
  },
  {
    type: 'group',
    label: 'Comment Filtering',
    fields: [
      {
        type: 'boolean',
        name: 'filterComments',
        label: 'Enable Filtering',
        helpText: 'Filter comments that meet the Filter Threshold to the Mod Queue for review (ignored if Comment Removal also triggers)',
        defaultValue: false,
      },
      {
        type: "number",
        name: "filterThreshold",
        label: "Filter Threshold [0-1]",
        helpText: `Filter comments from users with a User Score greater than or equal ` +
                  `to this value (should be between the Report and Remove Thresholds)`,
        defaultValue: 0.5,
        onValidate: validateThreshold,
      },
    ],
  },
  {
    type: 'group',
    label: 'Comment Removal',
    fields: [
      {
        type: 'boolean',
        name: 'removeComments',
        label: 'Enable Removal',
        helpText: 'Remove comments that meet the Remove Threshold',
        defaultValue: false,
      },
      {
        type: "number",
        name: "removeThreshold",
        label: "Remove Threshold [0-1]",
        helpText: `Remove comments from users with a User Score greater than or equal ` +
                  `to this value (should be greater than the Report and Filter Thresholds)`,
        defaultValue: 0.6,
        onValidate: validateThreshold,
      },
    ]
  },
  {
    type: 'string',
    name: 'ignoredMods',
    label: 'Ignored Moderators',
    helpText: 'Actions by these moderators are ignored and do not contribute to User Score (see README for implications). Enter as a comma-separated list',
    defaultValue: '',
  },
];

/**
 * Validates number of comments value from app configuration
 * @param event A SettingsFormFieldValidatorEvent object
 * @returns Returns a string containing an error message if invalid
 */
function validateNumComments(event: SettingsFormFieldValidatorEvent<number>): void | string {
  // Settings fields of type `number` currently force a value of 0 when no value
  // is submitted. This makes it impossible to check for empty fields. 
  if (event.value === undefined) {
    return "Required";
  }
  if (!Number.isInteger(event.value)) {
    return `Must be a positive integer greater than or equal to ${MIN_NUM_COMMENTS}`;
  }
  if (event.value < MIN_NUM_COMMENTS) {
    return `Must be greater than or equal to ${MIN_NUM_COMMENTS}`;
  }
  if (event.value > MAX_ITEMS) {
    return `Must be less than or equal to ${MAX_ITEMS}`;
  }
}

/**
 * Validates report, filter, and remove threshold values from app configuration
 * @param event A SettingsFormFieldValidatorEvent object
 * @returns Returns a string containing an error message if invalid
 */
function validateThreshold(event: SettingsFormFieldValidatorEvent<number>): void | string {
  // Settings fields of type `number` currently force a value of 0 when no value
  // is submitted. This makes it impossible to check for empty fields and means
  // that the threshold will be set to 0 even if the user did not mean to do so.
  if (event.value === undefined || Number.isNaN(event.value)) {
    return "Required. Use toggle above to disable.";
  }
  if (event.value < 0) {
    return "Must be greater than or equal to 0";
  }
  if (event.value > 1) {
    return "Must be less than or equal to 1";
  }
}

/**
 * Default values for app installation settings
 */
export const DEFAULT_APP_SETTINGS: AppSettings = {
  numComments: 10,
  reportComments: true,
  reportThreshold: 0.4,
  filterComments: false,
  filterThreshold: 0.5,
  removeComments: false,
  removeThreshold: 0.6,
  ignoredMods: "",
};

/**
 * Parse comma-separated ignored moderator usernames into a normalized lowercase Set
 * @param ignoredMods Raw comma-separated ignored moderators setting string
 * @returns Set of lowercased usernames without `u/` prefixes or whitespace
 */
export function parseIgnoredMods(ignoredMods: string | undefined): Set<string> {
  if (!ignoredMods) {
    return new Set();
  }
  const mods = ignoredMods
    .split(",")
    .map((mod) => mod.replace(/(\/?u\/)|\s/g, "").toLowerCase())
    .filter((mod) => mod.length > 0);
  return new Set(mods);
}

function resolveNumComments(value: number | undefined): number {
  if (value === undefined || !Number.isInteger(value) || value < MIN_NUM_COMMENTS || value > MAX_ITEMS) {
    return DEFAULT_APP_SETTINGS.numComments;
  }
  return value;
}

function resolveThreshold(value: number | undefined, fallback: number): number {
  if (value === undefined || Number.isNaN(value) || value < 0 || value > 1) {
    return fallback;
  }
  return value;
}

/**
 * Read current app installation settings with safe defaults
 * @param settings A SettingsClient object
 * @returns A Promise that resolves to a {@link AppSettings} object
 */
export async function getAppSettings(settings: SettingsClient): Promise<AppSettings> {
  const raw = (await settings.getAll()) as Partial<AppSettings>;
  return {
    numComments: resolveNumComments(raw.numComments),
    reportComments: raw.reportComments ?? DEFAULT_APP_SETTINGS.reportComments,
    reportThreshold: resolveThreshold(raw.reportThreshold, DEFAULT_APP_SETTINGS.reportThreshold),
    filterComments: raw.filterComments ?? DEFAULT_APP_SETTINGS.filterComments,
    filterThreshold: resolveThreshold(raw.filterThreshold, DEFAULT_APP_SETTINGS.filterThreshold),
    removeComments: raw.removeComments ?? DEFAULT_APP_SETTINGS.removeComments,
    removeThreshold: resolveThreshold(raw.removeThreshold, DEFAULT_APP_SETTINGS.removeThreshold),
    ignoredMods: raw.ignoredMods ?? DEFAULT_APP_SETTINGS.ignoredMods,
  };
}
