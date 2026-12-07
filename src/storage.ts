import { RedisClient } from "@devvit/public-api";
import { MAX_ITEMS, SCORE_PLACEHOLDER, USERS_KEY } from "./constants.js";
import { logger } from "./logger.js";
import { Histogram, UserData } from "./types.js";

/** Maximum number of sorted-set entries fetched per `zRange(..., { by: 'rank' })` call */
export const HISTOGRAM_PAGE_SIZE = 1000;

/** Number of `zRange` pages fetched concurrently per batch */
export const HISTOGRAM_PARALLEL_PAGES = 5;

/** Maximum nonzero-score users to paginate directly before falling back to binary-searched bins */
export const HISTOGRAM_MAX_PAGINATE_NONZERO = 50_000;

const POSITIVE_BIN_UPPER_BOUNDS = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
const POSITIVE_BIN_MIDPOINTS = [0.05, 0.15, 0.25, 0.35, 0.45, 0.55, 0.65, 0.75, 0.85, 0.95, 1.0];

/**
 * Initializes Redis storage for user
 * @param username A Reddit username
 * @param id A Reddit user thing ID (t2_*)
 * @param redis A RedisClient object
 * @returns A Promise that resolves to a {@link UserData} object
 */
export async function initUserData(username: string, id: string, redis: RedisClient): Promise<UserData> {
  // Initialize Redis hash
  await redis.hSet(username, {
    ['id']: id,
    ['name']: username,
    ['comment_ids']: "[]",
    ['removed_comment_ids']: "[]",
    ['score']: `${SCORE_PLACEHOLDER}`,
    ['numComments_for_score']: "0",
  });

  // Add to sorted set of all users
  await redis.zAdd(USERS_KEY, { member: username, score: SCORE_PLACEHOLDER });

  const data = await getUserData(username, redis);
  if (!data) {
    throw new Error(`u/${username}: Failed to initialize Redis storage`);
  }
  logger.storage.debug(`u/${username}: Initialized Redis storage`);
  return data;
}

/**
 * Read user data from Redis
 * @param username A Reddit username
 * @param redis A RedisClient object
 * @returns A Promise that resolves to a {@link UserData} object if the user exists
 */
export async function getUserData(username: string, redis: RedisClient): Promise<UserData | undefined> {
  const hash = await redis.hGetAll(username);

  // hgetall is currently returning an empty object instead 
  // of `undefined` when the key does not exist
  if (!hash || Object.keys(hash).length === 0) {
    return undefined;
  }

  // Ideally we would just store the whole UserData object as JSON
  // in Redis. However, because there is a risk for race conditions 
  // between the CommentSubmit and ModAction triggers, we need to be 
  // able to independently set the values of `comment_ids` and 
  // `removed_comment_ids` without writing the whole UserData object.
  // This necessitates use of a Redis hash and this somewhat kludge
  // parsing of its contents back into a UserData object.
  const data: UserData = {
    id: hash.id,
    name: hash.name,
    comment_ids: JSON.parse(hash.comment_ids),
    removed_comment_ids: JSON.parse(hash.removed_comment_ids),
    score: Number(hash.score),
    numComments_for_score: Number(hash.numComments_for_score),
  };

  return data;
}

/**
 * Write comments (and score) for user to Redis
 * @param data A {@link UserData} object
 * @param redis A RedisClient object
 */
export async function storeComments(data: UserData, redis: RedisClient) {
  // Update comments and score in user hash
  await redis.hSet(data.name, {
    ['comment_ids']: JSON.stringify(data.comment_ids),
    ['score']: JSON.stringify(data.score),
    ['numComments_for_score']: JSON.stringify(data.numComments_for_score),
  });

  // Update score in sorted set of all users
  await redis.zAdd(USERS_KEY, { member: data.name, score: data.score });
}

/**
 * Write removed comments (and score) for user to Redis
 * @param data A {@link UserData} object
 * @param redis A RedisClient object
 */
export async function storeRemovedComments(data: UserData, redis: RedisClient) {
  // Update removed comments and score in user hash
  await redis.hSet(data.name, {
    ['removed_comment_ids']: JSON.stringify(data.removed_comment_ids),
    ['score']: JSON.stringify(data.score),
    ['numComments_for_score']: JSON.stringify(data.numComments_for_score),
  });

  // Update score in sorted set of all users
  await redis.zAdd(USERS_KEY, { member: data.name, score: data.score });
}

/**
 * Write score for user to Redis
 * @param data A {@link UserData} object
 * @param redis A RedisClient object
 */
export async function storeScore(data: UserData, redis: RedisClient) {
  // Update score and settings window in user hash
  await redis.hSet(data.name, {
    ['score']: JSON.stringify(data.score),
    ['numComments_for_score']: JSON.stringify(data.numComments_for_score),
  });

  // Update score in sorted set of all users
  await redis.zAdd(USERS_KEY, { member: data.name, score: data.score });
}

/**
 * Map a user score to its histogram bin index (0..12)
 * without floating-point division drift.
 */
function getBinIndex(score: number): number {
  if (score < 0) return 0;
  if (score === 0) return 1;
  if (score >= 1) return 12;
  for (let i = 0; i < POSITIVE_BIN_UPPER_BOUNDS.length; i++) {
    if (score <= POSITIVE_BIN_UPPER_BOUNDS[i]) {
      return i + 2;
    }
  }
  return 11;
}

/**
 * Compute mean and median of an ascending-sorted array of positive scores
 */
function computeMeanAndMedian(sortedScores: number[]): { mean: number; median: number } {
  const sum = sortedScores.reduce((a, b) => a + b, 0);
  const mean = sum / sortedScores.length;
  const idx = Math.floor(sortedScores.length / 2);
  const median =
    sortedScores.length % 2 === 1
      ? sortedScores[idx]
      : (sortedScores[idx - 1] + sortedScores[idx]) / 2;
  return { mean, median };
}

/**
 * Binary search the smallest rank in `[low, high)` whose score satisfies `predicate`.
 * Returns `high` if no element in `[low, high)` satisfies `predicate`.
 */
async function findFirstRank(
  redis: RedisClient,
  low: number,
  high: number,
  predicate: (score: number) => boolean
): Promise<number> {
  let lo = low;
  let hi = high;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const items = await redis.zRange(USERS_KEY, mid, mid, { by: 'rank' });
    if (items.length === 0) {
      hi = mid;
      continue;
    }
    if (predicate(items[0].score)) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  return lo;
}

/**
 * Generate histogram of all current User Scorer data
 * 
 * The histogram is split into 13 bins:
 * 
 *           x = -1.0 (Unassigned)
 *           x = 0.0
 *     0.0 < x ≤ 0.1
 *     0.1 < x ≤ 0.2
 *     0.2 < x ≤ 0.3
 *     0.3 < x ≤ 0.4
 *     0.4 < x ≤ 0.5
 *     0.5 < x ≤ 0.6
 *     0.6 < x ≤ 0.7
 *     0.7 < x ≤ 0.8
 *     0.8 < x ≤ 0.9
 *     0.9 < x < 1.0 (Exclude 1.0)
 *           x = 1.0
 * 
 * Uses rank-based `zRange` queries (with binary search over `-1.0` and `0.0` blocks
 * for large subreddits) to avoid Devvit's 1,000-entry cap on score-based `zRange`.
 * 
 * @param redis A RedisClient object
 * @param maxPaginateNonzero Max nonzero-score users to paginate directly before using binary-searched bins
 * @returns A Promise that resolves to a {@link Histogram} object
 */
export async function getHistogram(
  redis: RedisClient,
  maxPaginateNonzero: number = HISTOGRAM_MAX_PAGINATE_NONZERO
): Promise<Histogram> {
  const histogram: Histogram = {
    count: 0,
    count_scored: 0,
    bins: [
      { label: "      x =-1.0", count: 0 }, // Unassigned
      { label: "      x = 0.0", count: 0 },
      { label: "0.0 < x ≤ 0.1", count: 0 },
      { label: "0.1 < x ≤ 0.2", count: 0 },
      { label: "0.2 < x ≤ 0.3", count: 0 },
      { label: "0.3 < x ≤ 0.4", count: 0 },
      { label: "0.4 < x ≤ 0.5", count: 0 },
      { label: "0.5 < x ≤ 0.6", count: 0 },
      { label: "0.6 < x ≤ 0.7", count: 0 },
      { label: "0.7 < x ≤ 0.8", count: 0 },
      { label: "0.8 < x ≤ 0.9", count: 0 },
      { label: "0.9 < x < 1.0", count: 0 },
      { label: "      x = 1.0", count: 0 },
    ],
    is_complete: true,
    mean: 0,
    median: 0,
  };

  const t0 = Date.now();
  const total = await redis.zCard(USERS_KEY);
  const tCard = Date.now();

  if (total === 0) {
    logger.storage.info(`No tracked users in ${USERS_KEY} (${tCard - t0}ms)`);
    return histogram;
  }

  let nonzeroCount = 0;

  if (total <= HISTOGRAM_PAGE_SIZE) {
    // Fast path: fetch all entries in a single rank query
    const allUsers = await redis.zRange(USERS_KEY, 0, total - 1, { by: 'rank' });
    const nonzeroScores: number[] = [];
    for (const user of allUsers) {
      histogram.bins[getBinIndex(user.score)].count++;
      if (user.score > 0) {
        nonzeroScores.push(user.score);
      }
    }
    nonzeroCount = nonzeroScores.length;
    if (nonzeroScores.length > 0) {
      const stats = computeMeanAndMedian(nonzeroScores);
      histogram.mean = stats.mean;
      histogram.median = stats.median;
    }
    histogram.count = allUsers.length;
    histogram.count_scored = histogram.count - histogram.bins[0].count;
    if (histogram.count !== total) {
      histogram.is_complete = false;
      logger.storage.warn(
        `Mismatch between sorted set cardinality (${total}) and processed users (${histogram.count})`
      );
    } else {
      logger.storage.info(
        `Histogram fast path: processed ${histogram.count} users in ${Date.now() - t0}ms (zCard=${tCard - t0}ms)`
      );
    }
  } else {
    // Large subreddit path: binary search past unassigned (-1.0) and zero (0.0) blocks
    const firstScoredRank = await findFirstRank(redis, 0, total, (s) => s >= 0);
    const firstPositiveRank = await findFirstRank(redis, firstScoredRank, total, (s) => s > 0);
    const tSearch = Date.now();

    histogram.bins[0].count = firstScoredRank;
    histogram.bins[1].count = firstPositiveRank - firstScoredRank;
    const expectedNonzero = total - firstPositiveRank;

    if (expectedNonzero === 0) {
      histogram.count = total;
      histogram.count_scored = histogram.bins[1].count;
      logger.storage.info(
        `Histogram rank search: ${total} users (unscored=${histogram.bins[0].count}, zero=${histogram.bins[1].count}, nonzero=0) in ${tSearch - t0}ms`
      );
    } else if (expectedNonzero <= maxPaginateNonzero) {
      // Paginate nonzero users in parallel batches of rank chunks
      const pageRanges: Array<{ start: number; stop: number }> = [];
      for (let start = firstPositiveRank; start < total; start += HISTOGRAM_PAGE_SIZE) {
        pageRanges.push({
          start,
          stop: Math.min(start + HISTOGRAM_PAGE_SIZE - 1, total - 1),
        });
      }

      const nonzeroScores: number[] = [];
      for (let i = 0; i < pageRanges.length; i += HISTOGRAM_PARALLEL_PAGES) {
        const batch = pageRanges.slice(i, i + HISTOGRAM_PARALLEL_PAGES);
        const pages = await Promise.all(
          batch.map(({ start, stop }) => redis.zRange(USERS_KEY, start, stop, { by: 'rank' }))
        );
        for (const page of pages) {
          for (const user of page) {
            histogram.bins[getBinIndex(user.score)].count++;
            if (user.score > 0) {
              nonzeroScores.push(user.score);
            }
          }
        }
      }

      nonzeroCount = nonzeroScores.length;
      if (nonzeroScores.length > 0) {
        const stats = computeMeanAndMedian(nonzeroScores);
        histogram.mean = stats.mean;
        histogram.median = stats.median;
      }

      histogram.count = histogram.bins.reduce((a, b) => a + b.count, 0);
      histogram.count_scored = histogram.count - histogram.bins[0].count;
      if (histogram.count !== total) {
        histogram.is_complete = false;
        logger.storage.warn(
          `Mismatch between sorted set cardinality (${total}) and processed users ` +
          `(${histogram.count}); missing=${total - histogram.count}`
        );
      } else {
        logger.storage.info(
          `Histogram rank pagination: ${histogram.count} users (unscored=${histogram.bins[0].count}, ` +
          `zero=${histogram.bins[1].count}, nonzero=${nonzeroCount}, pages=${pageRanges.length}, ` +
          `zCard=${tCard - t0}ms, search=${tSearch - tCard}ms, paginate=${Date.now() - tSearch}ms)`
        );
      }
    } else {
      // Mega-subreddit fallback: binary search remaining bin boundaries in parallel + 1 RPC for exact median
      const midLow = firstPositiveRank + Math.floor((expectedNonzero - 1) / 2);
      const midHigh = firstPositiveRank + Math.floor(expectedNonzero / 2);

      const [thresholdRanks, medianItems] = await Promise.all([
        Promise.all([
          ...POSITIVE_BIN_UPPER_BOUNDS.map((bound) =>
            findFirstRank(redis, firstPositiveRank, total, (s) => s > bound)
          ),
          findFirstRank(redis, firstPositiveRank, total, (s) => s >= 1),
        ]),
        redis.zRange(USERS_KEY, midLow, midHigh, { by: 'rank' }),
      ]);

      const boundaries = [firstPositiveRank, ...thresholdRanks, total];
      let weightedSum = 0;
      for (let i = 0; i < POSITIVE_BIN_MIDPOINTS.length; i++) {
        const binCount = Math.max(0, boundaries[i + 1] - boundaries[i]);
        histogram.bins[i + 2].count = binCount;
        weightedSum += binCount * POSITIVE_BIN_MIDPOINTS[i];
      }

      nonzeroCount = histogram.bins.slice(2).reduce((a, b) => a + b.count, 0);
      histogram.mean = weightedSum / nonzeroCount;
      histogram.is_mean_estimated = true;

      if (medianItems.length === 2) {
        histogram.median = (medianItems[0].score + medianItems[1].score) / 2;
      } else if (medianItems.length === 1) {
        histogram.median = medianItems[0].score;
      }

      histogram.count = histogram.bins.reduce((a, b) => a + b.count, 0);
      histogram.count_scored = histogram.count - histogram.bins[0].count;
      logger.storage.info(
        `Histogram binary-search fallback: ${histogram.count} users (unscored=${histogram.bins[0].count}, ` +
        `zero=${histogram.bins[1].count}, nonzero=${nonzeroCount}, zCard=${tCard - t0}ms, ` +
        `total=${Date.now() - t0}ms)`
      );
    }
  }

  // Log summary to console
  let txt = `Histogram summary (${Date.now() - t0}ms):\n` +
    `Tracked Users: ${histogram.count} / ${total}${
      histogram.is_complete ? "" : " (Warning! Failed to process all users)"
    }\n` +
    `Unscored Users: ${histogram.bins[0].count}\n` +
    `Scored Users: ${histogram.count_scored}\n` +
    `Nonzero Scored Users: ${nonzeroCount}\n` +
    `Mean (Nonzero${histogram.is_mean_estimated ? ", estimated" : ""}): ${histogram.mean}\n` +
    `Median (Nonzero): ${histogram.median}\n` +
    `-----------------\n`;
  histogram.bins.slice(1).forEach(bin => {
    txt += `${bin.label}: ${bin.count}\n`;
  });
  txt += `-----------------`;
  logger.storage.info(txt);

  return histogram;
}

/**
 * Trim array to adhere to item tracking limit
 * @param array String array to trim
 * @returns Trimmed string array
 */
export function trimArray(array: string[]): string[] {
  while (array.length > MAX_ITEMS) {
    const id = array.shift();
    logger.storage.debug(`Purged ${id} from tracking`);
  }
  return array;
}
