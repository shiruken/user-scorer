import { RedisClient } from "@devvit/public-api";
import { MAX_ITEMS, SCORE_PLACEHOLDER, USERS_KEY } from "./constants.js";
import { logger } from "./logger.js";
import { Histogram, UserData } from "./types.js";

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
  let hash = await redis.hGetAll(username);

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
  // Update score in user hash
  await redis.hSet(data.name, {
    ['score']: JSON.stringify(data.score),
  });

  // Update score in sorted set of all users
  await redis.zAdd(USERS_KEY, { member: data.name, score: data.score });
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
 * @param redis A RedisClient object
 * @returns A Promise that resolves to a {@link Histogram} object
 */
export async function getHistogram(redis: RedisClient): Promise<Histogram> {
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

  // Count users with unassigned (x = -1.0) scores
  const users_unassigned = await redis.zRange(USERS_KEY, -1, -1, { by: 'score' });
  const t1 = Date.now();
  histogram.bins[0].count = users_unassigned.length;

  // Count users with x = 0.0 scores
  const users_zero = await redis.zRange(USERS_KEY, 0, 0, { by: 'score' });
  const t2 = Date.now();
  histogram.bins[1].count = users_zero.length;

  // Count users with x = 1.0 scores
  const users_one = await redis.zRange(USERS_KEY, 1, 1, { by: 'score' });
  const t3 = Date.now();
  histogram.bins[12].count = users_one.length;

  // Get all users with 0.0 < x < 1.0 scores and calculate histogram
  // 0.001 and 0.999 are the min and max values possible with 1000 item limit
  const users = await redis.zRange(USERS_KEY, 0.00001, 0.99999, { by: 'score' });
  const t4 = Date.now();
  for (const user of users) {
    const idx = Math.ceil(user.score / 0.1) + 1;
    histogram.bins[idx].count++;
  }

  logger.storage.info(
    `Histogram zRange counts: unassigned=${users_unassigned.length} (${t1 - t0}ms), ` +
    `zero=${users_zero.length} (${t2 - t1}ms), ` +
    `one=${users_one.length} (${t3 - t2}ms), ` +
    `between=${users.length} (${t4 - t3}ms)`
  );

  const cappedBuckets: string[] = [];
  if (users_unassigned.length >= 1000) cappedBuckets.push(`unassigned(${users_unassigned.length})`);
  if (users_zero.length >= 1000) cappedBuckets.push(`zero(${users_zero.length})`);
  if (users_one.length >= 1000) cappedBuckets.push(`one(${users_one.length})`);
  if (users.length >= 1000) cappedBuckets.push(`between(${users.length})`);
  if (cappedBuckets.length > 0) {
    logger.storage.warn(
      `Histogram zRange hit >=1000 entries (possible Devvit zRange cap): ${cappedBuckets.join(", ")}`
    );
  }

  histogram.count = histogram.bins.reduce((a, b) => a + b.count, 0);
  histogram.count_scored = histogram.count - histogram.bins[0].count;

  if (histogram.count == 0) {
    logger.storage.info(`No tracked users in ${USERS_KEY} (${Date.now() - t0}ms)`);
    return histogram;
  }

  const count = await redis.zCard(USERS_KEY);
  const t5 = Date.now();
  if (count != histogram.count) {
    histogram.is_complete = false;
    logger.storage.warn(
      `Mismatch between sorted set cardinality (${count}) and processed users ` +
      `(${histogram.count}); missing=${count - histogram.count} (zCard=${t5 - t4}ms)`
    );
  } else {
    logger.storage.info(
      `Processed all ${histogram.count} tracked users (zCard=${count} in ${t5 - t4}ms)`
    );
  }

  // Calculate bulk statistics
  // Excluding x = 0.0 scores
  // Including x = 1.0 scores
  const nonzeroUsers = [...users, ...users_one];
  if (nonzeroUsers.length > 0) {
    histogram.mean = nonzeroUsers.reduce((a, b) => a + b.score, 0) / nonzeroUsers.length;

    const idx = Math.floor(nonzeroUsers.length / 2); // Middle index
    if (nonzeroUsers.length % 2) {
      histogram.median = nonzeroUsers[idx].score;
    } else {
      histogram.median = (nonzeroUsers[idx - 1].score + nonzeroUsers[idx].score) / 2;
    }
  }

  // Log summary to console
  let txt = `Histogram summary (${Date.now() - t0}ms):\n` +
    `Tracked Users: ${histogram.count} / ${count}${
      histogram.is_complete ? "" : " (Warning! Failed to process all users)"
    }\n` +
    `Unscored Users: ${histogram.bins[0].count}\n` +
    `Scored Users: ${histogram.count_scored}\n` +
    `Nonzero Scored Users: ${nonzeroUsers.length}\n` +
    `Mean (Nonzero): ${histogram.mean}\n` +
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
