import { MIN_NUM_COMMENTS, SCORE_PLACEHOLDER } from "./constants.js";
import { UserData } from "./types.js";

/**
 * Calculate the User Score for a user based on their recent comments
 * 
 * User Score = Fraction of recent comments that have been removed.
 * Possible values range between [0, 1]. A minimum of five tracked
 * comments are necessary to assign a non-placeholder value.
 * @param data {@link UserData} for the target user
 * @param n_comments Number of recent comments to use for calculating the User Score
 * @returns A User Score
 */
export function calculateScore(data: UserData, n_comments: number): number {
  if (data.comment_ids.length < MIN_NUM_COMMENTS) {
    return SCORE_PLACEHOLDER;
  }
  const ids = data.comment_ids.slice(-n_comments);
  const removed = ids.filter(id => data.removed_comment_ids.includes(id));
  const score = removed.length / ids.length;
  return score;
}

/**
 * Format a numeric score with at least 1 and at most `maxDecimals` decimal places.
 * Uses `toFixed` instead of `toLocaleString` options so rounding is deterministic
 * even in runtimes without full ICU/Intl support.
 * @param value Numeric score to format
 * @param maxDecimals Maximum number of fractional digits (defaults to 2)
 * @returns Formatted score string (e.g. `"0.0"`, `"0.4"`, `"0.52"`)
 */
export function formatScore(value: number, maxDecimals: number = 2): string {
  const fixed = value.toFixed(maxDecimals);
  const trimmed = fixed.replace(/(\.\d*?[1-9])0+$|(\.\d)0+$/, "$1$2");
  return trimmed === "-0.0" ? "0.0" : trimmed;
}
