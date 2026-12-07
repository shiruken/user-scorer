import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_ITEMS, SCORE_PLACEHOLDER, USERS_KEY } from "./constants.js";
import {
  getHistogram,
  getUserData,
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
    it("updates score in user hash and sorted set", async () => {
      const hSet = vi.fn().mockResolvedValue(1);
      const zAdd = vi.fn().mockResolvedValue(1);
      const redis = { hSet, zAdd } as unknown as RedisClient;
      const data = makeUserData({ score: 0.75 });

      await storeScore(data, redis);

      expect(hSet).toHaveBeenCalledWith("testuser", {
        score: "0.75",
      });
      expect(zAdd).toHaveBeenCalledWith(USERS_KEY, {
        member: "testuser",
        score: 0.75,
      });
    });
  });

  describe("getHistogram", () => {
    it("returns empty histogram early without querying zCard when no users are tracked", async () => {
      vi.spyOn(console, "log").mockImplementation(() => {});
      const zRange = vi.fn().mockResolvedValue([]);
      const zCard = vi.fn();
      const redis = { zRange, zCard } as unknown as RedisClient;

      const histogram = await getHistogram(redis);

      expect(zRange).toHaveBeenCalledTimes(4);
      expect(zCard).not.toHaveBeenCalled();
      expect(histogram.count).toBe(0);
      expect(histogram.count_scored).toBe(0);
      expect(histogram.is_complete).toBe(true);
      expect(histogram.bins).toHaveLength(13);
      expect(histogram.bins.every((b) => b.count === 0)).toBe(true);
    });

    it("bins scores across all 13 ranges and computes mean and median for odd nonzero counts", async () => {
      vi.spyOn(console, "log").mockImplementation(() => {});
      const zRange = vi.fn().mockImplementation((_key: string, min: number, max: number) => {
        if (min === -1 && max === -1) {
          return Promise.resolve([
            { member: "unscored1", score: -1 },
            { member: "unscored2", score: -1 },
          ]);
        }
        if (min === 0 && max === 0) {
          return Promise.resolve([{ member: "zero1", score: 0 }]);
        }
        if (min === 1 && max === 1) {
          return Promise.resolve([{ member: "one1", score: 1 }]);
        }
        return Promise.resolve([
          { member: "u01", score: 0.1 },
          { member: "u02", score: 0.25 },
          { member: "u05", score: 0.5 },
          { member: "u095", score: 0.95 },
        ]);
      });
      const zCard = vi.fn().mockResolvedValue(8);
      const redis = { zRange, zCard } as unknown as RedisClient;

      const histogram = await getHistogram(redis);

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
      // Nonzero scores: [0.1, 0.25, 0.5, 0.95, 1.0] -> mean = 2.8 / 5 = 0.56, median = 0.5
      expect(histogram.mean).toBeCloseTo(0.56);
      expect(histogram.median).toBe(0.5);
    });

    it("computes median as average of middle two values for even nonzero counts", async () => {
      vi.spyOn(console, "log").mockImplementation(() => {});
      const zRange = vi.fn().mockImplementation((_key: string, min: number, max: number) => {
        if (min === -1 && max === -1) return Promise.resolve([]);
        if (min === 0 && max === 0) return Promise.resolve([]);
        if (min === 1 && max === 1) return Promise.resolve([{ member: "u4", score: 1 }]);
        return Promise.resolve([
          { member: "u1", score: 0.2 },
          { member: "u2", score: 0.4 },
          { member: "u3", score: 0.6 },
        ]);
      });
      const zCard = vi.fn().mockResolvedValue(4);
      const redis = { zRange, zCard } as unknown as RedisClient;

      const histogram = await getHistogram(redis);

      // Nonzero scores: [0.2, 0.4, 0.6, 1.0] -> mean = 0.55, median = (0.4 + 0.6) / 2 = 0.5
      expect(histogram.mean).toBeCloseTo(0.55);
      expect(histogram.median).toBeCloseTo(0.5);
      expect(histogram.is_complete).toBe(true);
    });

    it("marks histogram incomplete and logs warning when zCard does not match processed count", async () => {
      vi.spyOn(console, "log").mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const zRange = vi.fn().mockImplementation((_key: string, min: number, max: number) => {
        if (min === 1 && max === 1) return Promise.resolve([{ member: "u1", score: 1 }]);
        return Promise.resolve([]);
      });
      const zCard = vi.fn().mockResolvedValue(5);
      const redis = { zRange, zCard } as unknown as RedisClient;

      const histogram = await getHistogram(redis);

      expect(histogram.count).toBe(1);
      expect(histogram.is_complete).toBe(false);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "[storage] Mismatch between sorted set cardinality (5) and processed users (1); missing=4"
        )
      );
    });

    it("logs a cap warning when any zRange bucket returns >= 1000 entries", async () => {
      vi.spyOn(console, "log").mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const fullBucket = (score: number) =>
        Array.from({ length: 1000 }, (_, i) => ({ member: `u_${score}_${i}`, score }));
      const zRange = vi.fn().mockImplementation((_key: string, min: number, max: number) => {
        if (min === -1 && max === -1) return Promise.resolve(fullBucket(-1));
        if (min === 0 && max === 0) return Promise.resolve(fullBucket(0));
        if (min === 1 && max === 1) return Promise.resolve(fullBucket(1));
        return Promise.resolve(fullBucket(0.5));
      });
      const zCard = vi.fn().mockResolvedValue(4000);
      const redis = { zRange, zCard } as unknown as RedisClient;

      const histogram = await getHistogram(redis);

      expect(histogram.count).toBe(4000);
      expect(warnSpy).toHaveBeenCalledWith(
        "[storage] Histogram zRange hit >=1000 entries (possible Devvit zRange cap): unassigned(1000), zero(1000), one(1000), between(1000)"
      );
    });

    it("handles tracked users with no nonzero scores without throwing", async () => {
      vi.spyOn(console, "log").mockImplementation(() => {});
      const zRange = vi.fn().mockImplementation((_key: string, min: number, max: number) => {
        if (min === -1 && max === -1) return Promise.resolve([{ member: "u1", score: -1 }]);
        if (min === 0 && max === 0) return Promise.resolve([{ member: "u2", score: 0 }]);
        return Promise.resolve([]);
      });
      const zCard = vi.fn().mockResolvedValue(2);
      const redis = { zRange, zCard } as unknown as RedisClient;

      const histogram = await getHistogram(redis);

      expect(histogram.count).toBe(2);
      expect(histogram.count_scored).toBe(1);
      expect(histogram.mean).toBe(0);
      expect(histogram.median).toBe(0);
      expect(histogram.is_complete).toBe(true);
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
