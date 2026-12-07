import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_ITEMS, SCORE_PLACEHOLDER, USERS_KEY } from "./constants.js";
import {
  getHistogram,
  getUserData,
  HISTOGRAM_PAGE_SIZE,
  initUserData,
  storeComments,
  storeRemovedComments,
  storeScore,
  trimArray,
} from "./storage.js";
import type { RedisClient } from "@devvit/public-api";
import type { UserData } from "./types.js";

function makeUserData(overrides: Partial<UserData> = {}): UserData {
  return {
    id: "t2_user1",
    name: "testuser",
    comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5"],
    removed_comment_ids: ["t1_2", "t1_4"],
    score: 0.4,
    numComments_for_score: 10,
    ...overrides,
  };
}

/**
 * Helper to create a mock Redis sorted set backed by an ascending-sorted array of `{ member, score }`.
 */
function createRankRedisMock(entries: Array<{ member: string; score: number }>) {
  const sorted = [...entries].sort((a, b) => a.score - b.score);
  const zCard = vi.fn().mockResolvedValue(sorted.length);
  const zRange = vi.fn().mockImplementation(async (_key: string, start: number, stop: number) => {
    const end = stop < 0 ? sorted.length + stop : stop;
    return sorted.slice(start, end + 1);
  });
  return {
    redis: { zCard, zRange } as unknown as RedisClient,
    zCard,
    zRange,
  };
}

describe("storage", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("initUserData", () => {
    it("initializes user hash and sorted set entry and returns initialized UserData", async () => {
      vi.spyOn(console, "debug").mockImplementation(() => {});
      const hSet = vi.fn().mockResolvedValue(6);
      const zAdd = vi.fn().mockResolvedValue(1);
      const hGetAll = vi.fn().mockResolvedValue({
        id: "t2_abc",
        name: "alice",
        comment_ids: "[]",
        removed_comment_ids: "[]",
        score: `${SCORE_PLACEHOLDER}`,
        numComments_for_score: "0",
      });
      const redis = { hSet, zAdd, hGetAll } as unknown as RedisClient;

      const result = await initUserData("alice", "t2_abc", redis);

      expect(hSet).toHaveBeenCalledWith("alice", {
        id: "t2_abc",
        name: "alice",
        comment_ids: "[]",
        removed_comment_ids: "[]",
        score: `${SCORE_PLACEHOLDER}`,
        numComments_for_score: "0",
      });
      expect(zAdd).toHaveBeenCalledWith(USERS_KEY, {
        member: "alice",
        score: SCORE_PLACEHOLDER,
      });
      expect(hGetAll).toHaveBeenCalledWith("alice");
      expect(result).toEqual({
        id: "t2_abc",
        name: "alice",
        comment_ids: [],
        removed_comment_ids: [],
        score: SCORE_PLACEHOLDER,
        numComments_for_score: 0,
      });
    });

    it("throws when Redis fails to return initialized user hash", async () => {
      const hSet = vi.fn().mockResolvedValue(6);
      const zAdd = vi.fn().mockResolvedValue(1);
      const hGetAll = vi.fn().mockResolvedValue({});
      const redis = { hSet, zAdd, hGetAll } as unknown as RedisClient;

      await expect(initUserData("alice", "t2_abc", redis)).rejects.toThrow(
        "u/alice: Failed to initialize Redis storage"
      );
    });
  });

  describe("getUserData", () => {
    it("returns undefined when Redis hash is empty or undefined", async () => {
      const hGetAllEmpty = vi.fn().mockResolvedValue({});
      expect(
        await getUserData("missing", { hGetAll: hGetAllEmpty } as unknown as RedisClient)
      ).toBeUndefined();

      const hGetAllUndefined = vi.fn().mockResolvedValue(undefined);
      expect(
        await getUserData("missing", { hGetAll: hGetAllUndefined } as unknown as RedisClient)
      ).toBeUndefined();
    });

    it("parses Redis hash fields into a UserData object", async () => {
      const hGetAll = vi.fn().mockResolvedValue({
        id: "t2_user1",
        name: "testuser",
        comment_ids: '["t1_1","t1_2"]',
        removed_comment_ids: '["t1_2"]',
        score: "0.5",
        numComments_for_score: "10",
      });
      const redis = { hGetAll } as unknown as RedisClient;

      const result = await getUserData("testuser", redis);

      expect(hGetAll).toHaveBeenCalledWith("testuser");
      expect(result).toEqual({
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2"],
        removed_comment_ids: ["t1_2"],
        score: 0.5,
        numComments_for_score: 10,
      });
    });
  });

  describe("storeComments", () => {
    it("updates comment_ids, score, numComments_for_score, and sorted set", async () => {
      const hSet = vi.fn().mockResolvedValue(3);
      const zAdd = vi.fn().mockResolvedValue(1);
      const redis = { hSet, zAdd } as unknown as RedisClient;
      const data = makeUserData();

      await storeComments(data, redis);

      expect(hSet).toHaveBeenCalledWith("testuser", {
        comment_ids: JSON.stringify(data.comment_ids),
        score: JSON.stringify(data.score),
        numComments_for_score: JSON.stringify(data.numComments_for_score),
      });
      expect(zAdd).toHaveBeenCalledWith(USERS_KEY, {
        member: "testuser",
        score: 0.4,
      });
    });
  });

  describe("storeRemovedComments", () => {
    it("updates removed_comment_ids, score, numComments_for_score, and sorted set", async () => {
      const hSet = vi.fn().mockResolvedValue(3);
      const zAdd = vi.fn().mockResolvedValue(1);
      const redis = { hSet, zAdd } as unknown as RedisClient;
      const data = makeUserData();

      await storeRemovedComments(data, redis);

      expect(hSet).toHaveBeenCalledWith("testuser", {
        removed_comment_ids: JSON.stringify(data.removed_comment_ids),
        score: JSON.stringify(data.score),
        numComments_for_score: JSON.stringify(data.numComments_for_score),
      });
      expect(zAdd).toHaveBeenCalledWith(USERS_KEY, {
        member: "testuser",
        score: 0.4,
      });
    });
  });

  describe("storeScore", () => {
    it("updates score and numComments_for_score in user hash and sorted set", async () => {
      const hSet = vi.fn().mockResolvedValue(2);
      const zAdd = vi.fn().mockResolvedValue(1);
      const redis = { hSet, zAdd } as unknown as RedisClient;
      const data = makeUserData({ score: 0.75, numComments_for_score: 20 });

      await storeScore(data, redis);

      expect(hSet).toHaveBeenCalledWith("testuser", {
        score: "0.75",
        numComments_for_score: "20",
      });
      expect(zAdd).toHaveBeenCalledWith(USERS_KEY, {
        member: "testuser",
        score: 0.75,
      });
    });
  });

  describe("getHistogram", () => {
    it("returns empty histogram early without querying zRange when zCard is 0", async () => {
      vi.spyOn(console, "info").mockImplementation(() => {});
      const { redis, zRange } = createRankRedisMock([]);

      const histogram = await getHistogram(redis);

      expect(zRange).not.toHaveBeenCalled();
      expect(histogram.count).toBe(0);
      expect(histogram.count_scored).toBe(0);
      expect(histogram.is_complete).toBe(true);
      expect(histogram.bins).toHaveLength(13);
      expect(histogram.bins.every((b) => b.count === 0)).toBe(true);
    });

    it("uses single rank query on fast path (<= 1000 users) and computes odd median accurately", async () => {
      vi.spyOn(console, "info").mockImplementation(() => {});
      const { redis, zRange } = createRankRedisMock([
        { member: "unscored1", score: -1 },
        { member: "unscored2", score: -1 },
        { member: "zero1", score: 0 },
        { member: "u01", score: 0.1 },
        { member: "u02", score: 0.25 },
        { member: "u05", score: 0.5 },
        { member: "u095", score: 0.95 },
        { member: "one1", score: 1 },
      ]);

      const histogram = await getHistogram(redis);

      expect(zRange).toHaveBeenCalledTimes(1);
      expect(zRange).toHaveBeenCalledWith(USERS_KEY, 0, 7, { by: "rank" });
      expect(histogram.count).toBe(8);
      expect(histogram.count_scored).toBe(6);
      expect(histogram.is_complete).toBe(true);
      expect(histogram.bins[0].count).toBe(2); // x = -1.0
      expect(histogram.bins[1].count).toBe(1); // x = 0.0
      expect(histogram.bins[2].count).toBe(1); // 0.0 < x <= 0.1 (0.1)
      expect(histogram.bins[4].count).toBe(1); // 0.2 < x <= 0.3 (0.25)
      expect(histogram.bins[6].count).toBe(1); // 0.4 < x <= 0.5 (0.5)
      expect(histogram.bins[11].count).toBe(1); // 0.9 < x < 1.0 (0.95)
      expect(histogram.bins[12].count).toBe(1); // x = 1.0
      // Nonzero scores: [0.1, 0.25, 0.5, 0.95, 1.0] -> mean = 0.56, median = 0.5
      expect(histogram.mean).toBeCloseTo(0.56);
      expect(histogram.median).toBe(0.5);
    });

    it("computes median as average of middle two values for even nonzero counts", async () => {
      vi.spyOn(console, "info").mockImplementation(() => {});
      const { redis } = createRankRedisMock([
        { member: "u1", score: 0.2 },
        { member: "u2", score: 0.4 },
        { member: "u3", score: 0.6 },
        { member: "u4", score: 1 },
      ]);

      const histogram = await getHistogram(redis);

      expect(histogram.mean).toBeCloseTo(0.55);
      expect(histogram.median).toBeCloseTo(0.5);
      expect(histogram.is_complete).toBe(true);
    });

    it("handles fast-path tracked users with no nonzero scores without throwing", async () => {
      vi.spyOn(console, "info").mockImplementation(() => {});
      const { redis } = createRankRedisMock([
        { member: "u1", score: -1 },
        { member: "u2", score: 0 },
      ]);

      const histogram = await getHistogram(redis);

      expect(histogram.count).toBe(2);
      expect(histogram.count_scored).toBe(1);
      expect(histogram.mean).toBe(0);
      expect(histogram.median).toBe(0);
      expect(histogram.is_complete).toBe(true);
    });

    it("marks fast-path histogram incomplete when zRange returns fewer entries than zCard", async () => {
      vi.spyOn(console, "info").mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const redis = {
        zCard: vi.fn().mockResolvedValue(5),
        zRange: vi.fn().mockResolvedValue([{ member: "u1", score: 1 }]),
      } as unknown as RedisClient;

      const histogram = await getHistogram(redis);

      expect(histogram.count).toBe(1);
      expect(histogram.is_complete).toBe(false);
      expect(warnSpy).toHaveBeenCalledWith(
        "[storage] Mismatch between sorted set cardinality (5) and processed users (1)"
      );
    });

    it("binary-searches past -1 and 0 blocks and paginates nonzero scores for >1000 tracked users", async () => {
      vi.spyOn(console, "info").mockImplementation(() => {});
      const entries = [
        ...Array.from({ length: 1200 }, (_, i) => ({ member: `un_${i}`, score: -1 })),
        ...Array.from({ length: 800 }, (_, i) => ({ member: `z_${i}`, score: 0 })),
        ...Array.from({ length: 1000 }, (_, i) => ({ member: `low_${i}`, score: 0.2 })),
        ...Array.from({ length: 500 }, (_, i) => ({ member: `high_${i}`, score: 0.8 })),
        ...Array.from({ length: 100 }, (_, i) => ({ member: `one_${i}`, score: 1.0 })),
      ];
      const { redis } = createRankRedisMock(entries);

      const histogram = await getHistogram(redis);

      expect(histogram.count).toBe(3600);
      expect(histogram.count_scored).toBe(2400);
      expect(histogram.is_complete).toBe(true);
      expect(histogram.bins[0].count).toBe(1200);
      expect(histogram.bins[1].count).toBe(800);
      expect(histogram.bins[3].count).toBe(1000); // 0.1 < x <= 0.2
      expect(histogram.bins[9].count).toBe(500); // 0.7 < x <= 0.8
      expect(histogram.bins[12].count).toBe(100); // x = 1.0
      // Nonzero: 1000*0.2 + 500*0.8 + 100*1.0 = 700 / 1600 = 0.4375; median at ranks 799 & 800 -> 0.2
      expect(histogram.mean).toBeCloseTo(0.4375);
      expect(histogram.median).toBeCloseTo(0.2);
      expect(histogram.is_mean_estimated).toBeUndefined();
    });

    it("handles >1000 tracked users when all users are unscored or zero", async () => {
      vi.spyOn(console, "info").mockImplementation(() => {});
      const entries = [
        ...Array.from({ length: 700 }, (_, i) => ({ member: `un_${i}`, score: -1 })),
        ...Array.from({ length: 500 }, (_, i) => ({ member: `z_${i}`, score: 0 })),
      ];
      const { redis } = createRankRedisMock(entries);

      const histogram = await getHistogram(redis);

      expect(histogram.count).toBe(1200);
      expect(histogram.count_scored).toBe(500);
      expect(histogram.bins[0].count).toBe(700);
      expect(histogram.bins[1].count).toBe(500);
      expect(histogram.mean).toBe(0);
      expect(histogram.median).toBe(0);
      expect(histogram.is_complete).toBe(true);
    });

    it("handles concurrent shrinkage during large-subreddit binary search and pagination", async () => {
      vi.spyOn(console, "info").mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      // Simulate sorted set shrinking after zCard reported 1200
      const actualEntries = Array.from({ length: 500 }, (_, i) => ({ member: `u_${i}`, score: 0.5 }));
      const redis = {
        zCard: vi.fn().mockResolvedValue(HISTOGRAM_PAGE_SIZE + 200),
        zRange: vi.fn().mockImplementation(async (_key: string, start: number, stop: number) => {
          return actualEntries.slice(start, stop + 1);
        }),
      } as unknown as RedisClient;

      const histogram = await getHistogram(redis);

      expect(histogram.is_complete).toBe(false);
      expect(histogram.count).toBe(500);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("[storage] Mismatch between sorted set cardinality (1200)")
      );
    });

    it("handles pagination pages containing only non-positive entries after concurrent updates", async () => {
      vi.spyOn(console, "info").mockImplementation(() => {});
      const total = HISTOGRAM_PAGE_SIZE + 10;
      const redis = {
        zCard: vi.fn().mockResolvedValue(total),
        zRange: vi.fn().mockImplementation(async (_key: string, start: number, stop: number) => {
          // Single-item binary search sees positive scores at the very end,
          // then the page query returns 0.0 (simulating concurrent approvecomment)
          if (start === stop) {
            return [{ member: `u_${start}`, score: start < total - 2 ? 0 : 0.5 }];
          }
          return [
            { member: "u_a", score: 0 },
            { member: "u_b", score: 0 },
          ];
        }),
      } as unknown as RedisClient;

      const histogram = await getHistogram(redis);

      expect(histogram.count).toBe(total);
      expect(histogram.mean).toBe(0);
      expect(histogram.median).toBe(0);
    });

    it("uses parallel binary-search fallback when nonzero count exceeds maxPaginateNonzero (even and odd)", async () => {
      vi.spyOn(console, "info").mockImplementation(() => {});
      const baseEntries = [
        ...Array.from({ length: 600 }, (_, i) => ({ member: `un_${i}`, score: -1 })),
        ...Array.from({ length: 500 }, (_, i) => ({ member: `z_${i}`, score: 0 })),
        ...Array.from({ length: 10 }, (_, i) => ({ member: `b1_${i}`, score: 0.05 })),
        ...Array.from({ length: 20 }, (_, i) => ({ member: `b5_${i}`, score: 0.45 })),
        ...Array.from({ length: 10 }, (_, i) => ({ member: `b11_${i}`, score: 0.95 })),
        ...Array.from({ length: 10 }, (_, i) => ({ member: `one_${i}`, score: 1.0 })),
      ];
      // Even nonzero count = 50, force fallback with maxPaginateNonzero = 20
      const { redis: evenRedis } = createRankRedisMock(baseEntries);
      const evenHist = await getHistogram(evenRedis, 20);

      expect(evenHist.count).toBe(1150);
      expect(evenHist.count_scored).toBe(550);
      expect(evenHist.bins[0].count).toBe(600);
      expect(evenHist.bins[1].count).toBe(500);
      expect(evenHist.bins[2].count).toBe(10); // 0.0 < x <= 0.1
      expect(evenHist.bins[6].count).toBe(20); // 0.4 < x <= 0.5
      expect(evenHist.bins[11].count).toBe(10); // 0.9 < x < 1.0
      expect(evenHist.bins[12].count).toBe(10); // x = 1.0
      expect(evenHist.is_mean_estimated).toBe(true);
      // Estimated mean: (10*0.05 + 20*0.45 + 10*0.95 + 10*1.0) / 50 = 29 / 50 = 0.58
      expect(evenHist.mean).toBeCloseTo(0.58);
      // Exact median of 50 items (indices 24, 25) -> both 0.45
      expect(evenHist.median).toBeCloseTo(0.45);

      // Odd nonzero count = 51
      const { redis: oddRedis } = createRankRedisMock([
        ...baseEntries,
        { member: "one_extra", score: 1.0 },
      ]);
      const oddHist = await getHistogram(oddRedis, 20);
      expect(oddHist.count).toBe(1151);
      expect(oddHist.bins[12].count).toBe(11);
      expect(oddHist.median).toBeCloseTo(0.45);
      expect(oddHist.is_mean_estimated).toBe(true);
    });

    it("handles empty median slice or zero bin counts cleanly in binary-search fallback", async () => {
      vi.spyOn(console, "info").mockImplementation(() => {});
      const total = HISTOGRAM_PAGE_SIZE + 100;
      const redis = {
        zCard: vi.fn().mockResolvedValue(total),
        zRange: vi.fn().mockImplementation(async (_key: string, start: number, stop: number) => {
          // During initial search, pretend all elements > 0; during fallback, return empty
          if (start === stop) {
            return start === Math.floor(total / 2) ? [{ member: "u", score: 0.5 }] : [];
          }
          return [];
        }),
      } as unknown as RedisClient;

      const histogram = await getHistogram(redis, 10);
      expect(histogram.median).toBe(0);
    });
  });

  describe("trimArray", () => {
    it("leaves arrays with length <= MAX_ITEMS unchanged", () => {
      const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});
      const exact = Array.from({ length: MAX_ITEMS }, (_, i) => `t1_${i}`);

      const result = trimArray([...exact]);

      expect(result).toHaveLength(MAX_ITEMS);
      expect(result).toEqual(exact);
      expect(debugSpy).not.toHaveBeenCalled();
    });

    it("removes oldest elements from the front when array exceeds MAX_ITEMS", () => {
      const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});
      const items = Array.from({ length: MAX_ITEMS + 2 }, (_, i) => `t1_${i}`);

      const result = trimArray(items);

      expect(result).toHaveLength(MAX_ITEMS);
      expect(result[0]).toBe("t1_2");
      expect(result[result.length - 1]).toBe(`t1_${MAX_ITEMS + 1}`);
      expect(debugSpy).toHaveBeenCalledWith("[debug] [storage] Purged t1_0 from tracking");
      expect(debugSpy).toHaveBeenCalledWith("[debug] [storage] Purged t1_1 from tracking");
    });
  });
});
