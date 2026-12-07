import { describe, expect, it } from "vitest";
import { MIN_NUM_COMMENTS, SCORE_PLACEHOLDER } from "./constants.js";
import { calculateScore } from "./scorer.js";
import type { UserData } from "./types.js";

function makeUserData(commentIds: string[], removedCommentIds: string[] = []): UserData {
  return {
    id: "t2_user1",
    name: "testuser",
    comment_ids: commentIds,
    removed_comment_ids: removedCommentIds,
    score: SCORE_PLACEHOLDER,
    numComments_for_score: 0,
  };
}

describe("scorer", () => {
  describe("calculateScore", () => {
    it("returns SCORE_PLACEHOLDER when fewer than MIN_NUM_COMMENTS are tracked", () => {
      expect(calculateScore(makeUserData([]), 10)).toBe(SCORE_PLACEHOLDER);
      expect(calculateScore(makeUserData(["t1_1"], ["t1_1"]), 10)).toBe(SCORE_PLACEHOLDER);
      expect(
        calculateScore(
          makeUserData(["t1_1", "t1_2", "t1_3", "t1_4"], ["t1_1", "t1_2", "t1_3", "t1_4"]),
          10
        )
      ).toBe(SCORE_PLACEHOLDER);
    });

    it("calculates score once MIN_NUM_COMMENTS are tracked", () => {
      const ids = Array.from({ length: MIN_NUM_COMMENTS }, (_, i) => `t1_${i + 1}`);
      expect(calculateScore(makeUserData(ids, []), 10)).toBe(0);
      expect(calculateScore(makeUserData(ids, ["t1_2", "t1_4"]), 10)).toBe(0.4);
      expect(calculateScore(makeUserData(ids, ids), 10)).toBe(1);
    });

    it("only considers the last n_comments tracked comments", () => {
      const ids = Array.from({ length: 10 }, (_, i) => `t1_${i + 1}`);
      // Removals in older comments (t1_1..t1_5) should be excluded when n_comments = 5
      const data = makeUserData(ids, ["t1_1", "t1_2", "t1_3", "t1_10"]);
      expect(calculateScore(data, 5)).toBe(0.2);
      expect(calculateScore(data, 10)).toBe(0.4);
    });

    it("uses all tracked comments when n_comments exceeds comment_ids.length", () => {
      const ids = ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5", "t1_6"];
      const data = makeUserData(ids, ["t1_1", "t1_3", "t1_6"]);
      expect(calculateScore(data, 50)).toBe(0.5);
    });

    it("ignores removed comment IDs that are not in comment_ids", () => {
      const ids = ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5"];
      const data = makeUserData(ids, ["t1_1", "t1_unknown1", "t1_unknown2"]);
      expect(calculateScore(data, 10)).toBe(0.2);
    });
  });
});
