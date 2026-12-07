import { Context, JobContext, JSONObject, MenuItemOnPressEvent, ScheduledJobEvent, TriggerContext } from "@devvit/public-api";
import { CommentSubmit, ModAction } from "@devvit/protos";
import { DELAY_MODACTION_BY, MIN_NUM_COMMENTS } from "./constants.js";
import { buildReportMarkdown } from "./report.js";
import { calculateScore, formatScore } from "./scorer.js";
import { getAppSettings, parseIgnoredMods } from "./settings.js";
import { createUserData, getHistogram, getUserData, initUserData, storeComments, storeRemovedComments, storeScore, trimArray } from "./storage.js";
import { logger } from "./logger.js";
import { AppSettings, UserData } from "./types.js";

const ACTION_ATTEMPTS = 2;
const ACTION_RETRY_DELAY_MS = 1000;
const RECENT_COMMENT_DELAY_WINDOW_MS = 60_000;
const AUTO_DELAY_MODERATORS = new Set(["automoderator", "reddit"]);
const TRACKED_MOD_ACTIONS = new Set(["removecomment", "spamcomment", "approvecomment"]);

/**
 * Returns true if the given username is a system account that should not be tracked or scored
 */
function isIgnoredSystemUser(
  username: string,
  subredditName?: string,
  appSlug?: string
): boolean {
  const lower = username.toLowerCase();
  if (lower === "automoderator" || lower === "[deleted]") {
    return true;
  }
  if (subredditName && lower === `${subredditName.toLowerCase()}-modteam`) {
    return true;
  }
  if (appSlug && lower === appSlug.toLowerCase()) {
    return true;
  }
  return false;
}

/**
 * Returns true if a proto `createdAt` timestamp (seconds or milliseconds) is within the recent delay window
 */
function isRecentComment(createdAt: number | undefined): boolean {
  if (!createdAt || createdAt <= 0) {
    return false;
  }
  const createdAtMs = createdAt < 1e12 ? createdAt * 1000 : createdAt;
  const ageMs = Date.now() - createdAtMs;
  return Math.abs(ageMs) <= RECENT_COMMENT_DELAY_WINDOW_MS;
}

/**
 * Returns a skip reason if a fetched comment has already been moderated or deleted,
 * or `undefined` if it is still eligible for moderation actions
 */
function getSkipActionReason(commentAPI: {
  removed: boolean;
  spam: boolean;
  approved: boolean;
  authorName: string;
  body: string;
}): string | undefined {
  if (commentAPI.spam) {
    return "spam";
  }
  if (commentAPI.removed) {
    return "removed";
  }
  if (commentAPI.approved) {
    return "approved";
  }
  if (commentAPI.authorName.toLowerCase() === "[deleted]" && commentAPI.body === "[deleted]") {
    return "deleted";
  }
  return undefined;
}

/**
 * For a delayed ModAction, verify against Reddit's current comment state that a newer
 * moderator action has not already superseded it. Fails open on API errors so valid
 * mod actions are not dropped.
 */
async function isDelayedActionSuperseded(
  action: string,
  commentId: string,
  username: string,
  byMod: string,
  context: TriggerContext
): Promise<boolean> {
  try {
    const commentAPI = await context.reddit.getCommentById(commentId);
    if ((action === "removecomment" || action === "spamcomment") && commentAPI.approved) {
      logger.scheduler.debug(
        `u/${username}: Skipped delayed ${action}${byMod} on ${commentId}, comment is now approved`
      );
      return true;
    }
    if (action === "approvecomment" && (commentAPI.removed || commentAPI.spam)) {
      logger.scheduler.debug(
        `u/${username}: Skipped delayed ${action}${byMod} on ${commentId}, comment is now removed`
      );
      return true;
    }
  } catch (e) {
    logger.scheduler.warn(
      `u/${username}: Unable to verify current status of ${commentId} during delayed ${action}; proceeding`,
      e
    );
  }
  return false;
}

/**
 * Format a score for log output (keeping negative placeholder values as-is, rounding nonnegative scores to 3 decimals)
 */
function formatLogScore(score: number): string {
  return score < 0 ? `${score}` : formatScore(score, 3);
}

/**
 * Execute a comment moderation action (`remove` or `filter`) with one retry on transient Reddit API errors
 * @returns `true` if the action succeeded, `false` if all attempts failed
 */
async function retryCommentAction(
  labels: { past: string; gerund: string },
  commentId: string,
  username: string,
  score: number,
  action: () => Promise<void>
): Promise<boolean> {
  for (let attempt = 1; attempt <= ACTION_ATTEMPTS; attempt++) {
    try {
      await action();
      logger.comment.info(`u/${username}: ${labels.past} ${commentId} (score=${formatLogScore(score)})`);
      return true;
    } catch (e) {
      logger.comment.error(
        `u/${username}: Error ${labels.gerund} ${commentId} (attempt ${attempt}/${ACTION_ATTEMPTS})`,
        e
      );
      if (attempt < ACTION_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, ACTION_RETRY_DELAY_MS));
      }
    }
  }
  return false;
}

/**
 * Track and action new comments
 * @param event A CommentSubmit trigger object
 * @param context A TriggerContext object
 */
export async function onCommentSubmit(event: CommentSubmit, context: TriggerContext) {
  const comment = event.comment;
  if (!comment?.id) {
    logger.comment.warn("Missing comment in CommentSubmit event; skipping");
    return;
  }

  const user = event.author;
  if (!user?.name) {
    logger.comment.warn(`Missing author in CommentSubmit event on ${comment.id}; skipping`);
    return;
  }

  // Ignore comments from system accounts (AutoModerator, ModTeam, deleted, or app account)
  if (isIgnoredSystemUser(user.name, event.subreddit?.name, context.appSlug)) {
    return;
  }

  let data = await getUserData(user.name, context.redis);
  const isNewUser = !data;
  if (!data) {
    data = createUserData(user.name, user.id);
  }

  if (data.comment_ids.includes(comment.id)) {
    logger.comment.debug(`u/${user.name}: Skipped ${comment.id}, already tracked`);
    return;
  }

  const settings = await getAppSettings(context.settings);
  const flag_ignored = parseIgnoredMods(settings.ignoredMods).size > 0 ? "*" : "";

  // Determine whether this comment should be actioned based on the user's history
  // before tracking the new comment
  let shouldReport = false;
  let shouldFilter = false;
  let shouldRemove = false;
  let actionScore = data.score;
  let actionReason = "";

  if (settings.reportComments || settings.filterComments || settings.removeComments) {
    if (data.comment_ids.length >= MIN_NUM_COMMENTS) {
      // Recalculate score if app settings changed or stored score is uninitialized
      if (settings.numComments !== data.numComments_for_score || data.score < 0) {
        data.score = calculateScore(data, settings.numComments);
        logger.comment.debug(`u/${user.name}: Recalculated score (score=${formatLogScore(data.score)})`);
      }

      actionScore = data.score;
      shouldReport = settings.reportComments && actionScore >= settings.reportThreshold;
      shouldFilter = settings.filterComments && actionScore >= settings.filterThreshold;
      shouldRemove = settings.removeComments && actionScore >= settings.removeThreshold;

      if (shouldReport || shouldFilter || shouldRemove) {
        const score_fmt = formatScore(actionScore, 2);
        const num_recent_comments = Math.min(data.comment_ids.length, settings.numComments);
        const num_recent_removed = Math.round(num_recent_comments * actionScore);
        actionReason =
          `Bad User Score (${score_fmt}: ${num_recent_removed}${flag_ignored} ` +
          `of ${num_recent_comments} recent comments removed)`;
      }
    } else {
      logger.comment.debug(
        `u/${user.name}: Insufficient history to action ${comment.id} ` +
        `(comments=${data.comment_ids.length})`
      );
    }
  } else {
    logger.comment.warn('No actions are enabled in app Installation Settings');
  }

  // Persist comment tracking before executing Reddit API moderation actions.
  // This minimizes the race window with concurrent ModAction triggers (including
  // our own filter/remove actions) and ensures tracking is never lost if an API call fails.
  data.comment_ids.push(comment.id);
  data.comment_ids = trimArray(data.comment_ids);
  data.score = calculateScore(data, settings.numComments);
  data.numComments_for_score = settings.numComments;
  if (isNewUser) {
    await initUserData(data, context.redis);
  } else {
    await storeComments(data, context.redis);
  }
  logger.comment.info(
    `u/${user.name}: Added ${comment.id} (comments=${data.comment_ids.length}, ` +
    `removed=${data.removed_comment_ids.length}${flag_ignored}, score=${formatLogScore(data.score)})`
  );

  // Execute moderation actions if eligible and comment is not already moderated or deleted
  if (shouldReport || shouldFilter || shouldRemove) {
    if (comment.spam || comment.deleted) {
      logger.comment.debug(
        `u/${user.name}: ${comment.id} is already ${comment.spam ? "spam" : "deleted"}, skipping actions`
      );
      return;
    }

    let commentAPI;
    try {
      commentAPI = await context.reddit.getCommentById(comment.id);
    } catch (e) {
      logger.comment.error(`u/${user.name}: Error fetching ${comment.id}`, e);
      return;
    }

    const skipReason = getSkipActionReason(commentAPI);
    if (skipReason) {
      logger.comment.debug(`u/${user.name}: ${commentAPI.id} is already ${skipReason}, skipping actions`);
      return;
    }

    // Report
    if (shouldReport) {
      await context.reddit
        .report(commentAPI, { reason: actionReason })
        .then(() => logger.comment.info(`u/${user.name}: Reported ${commentAPI.id} (score=${formatLogScore(actionScore)})`))
        .catch((e) => logger.comment.error(`u/${user.name}: Error reporting ${commentAPI.id}`, e));
    }

    // Remove (takes precedence over filter when both trigger)
    if (shouldRemove) {
      const removed = await retryCommentAction(
        { past: "Removed", gerund: "removing" },
        commentAPI.id,
        user.name,
        actionScore,
        () => commentAPI.remove()
      );
      if (removed) {
        await commentAPI
          .addRemovalNote({
            reasonId: "",
            modNote: actionReason,
          })
          .catch((e) =>
            logger.comment.error(`u/${user.name}: Error adding removal note to ${commentAPI.id}`, e)
          );
      }
    } else if (shouldFilter) {
      await retryCommentAction(
        { past: "Filtered", gerund: "filtering" },
        commentAPI.id,
        user.name,
        actionScore,
        () => commentAPI.filter({ reason: actionReason })
      );
    }
  }
}

/**
 * Check mod action for tracking comment removal status
 * @param event A ModAction trigger object
 * @param context A TriggerContext object
 */
export async function onModAction(event: ModAction, context: TriggerContext) {
  const action = event.action;
  if (!action) {
    logger.modaction.warn("Missing action in ModAction event; skipping");
    return;
  }

  // We only care about comment removals and approvals
  if (!TRACKED_MOD_ACTIONS.has(action)) {
    return;
  }

  const comment = event.targetComment;
  if (!comment?.id) {
    logger.modaction.warn(`Missing targetComment in ${action} ModAction event; skipping`);
    return;
  }

  const user = event.targetUser;
  if (!user?.name) {
    logger.modaction.warn(`Missing targetUser in ${action} ModAction event on ${comment.id}; skipping`);
    return;
  }

  // Ignore actions targeting AutoModerator, subreddit mod team accounts, deleted accounts, or app account
  if (isIgnoredSystemUser(user.name, event.subreddit?.name, context.appSlug)) {
    return;
  }

  const moderator = event.moderator;
  if (!moderator?.name) {
    logger.modaction.warn(`Missing moderator in ${action} ModAction event on ${comment.id}; skipping`);
    return;
  }

  // Parse ignored mods
  const settings = await getAppSettings(context.settings);
  const ignoredModsSet = parseIgnoredMods(settings.ignoredMods);
  if (ignoredModsSet.has(moderator.name.toLowerCase())) {
    logger.modaction.debug(
      `u/${user.name}: Skipped ${action} on ${comment.id}, ` +
      `actions by u/${moderator.name} are ignored`
    );
    return;
  }

  const data = await getUserData(user.name, context.redis);

  // If user data doesn't exist or the comment is missing from tracked
  // comments, then delay processing the mod action to allow for comment
  // tracking to complete. This helps address the race condition that
  // exists between the CommentSubmit and ModAction triggers.
  if (!data || !data.comment_ids.includes(comment.id)) {
    const shouldDelay =
      AUTO_DELAY_MODERATORS.has(moderator.name.toLowerCase()) ||
      isRecentComment(comment.createdAt);

    if (shouldDelay) {
      const now = new Date();
      const delay = new Date(now.getTime() + DELAY_MODACTION_BY * 1000);
      await context.scheduler.runJob({
        name: "delayedModAction",
        runAt: delay,
        data: {
          action: action,
          username: user.name,
          comment_id: comment.id,
          moderator: moderator.name,
        },
      });
      logger.modaction.debug(
        `u/${user.name}: Delaying processing of ${action} ` +
        `by u/${moderator.name} on ${comment.id}`
      );
    } else {
      logger.modaction.debug(
        `u/${user.name}: Skipped ${action} on ${comment.id} ` +
        `by u/${moderator.name}, user or comment not tracked`
      );
    }
    return;
  }

  await processModAction(data, action, user.name, comment.id, context, moderator.name, settings);
}

/**
 * Process mod action to track comment removal status
 * @param data A {@link UserData} object
 * @param action A ModAction action (removecomment, spamcomment, or approvecomment)
 * @param username A user name
 * @param comment_id A comment id (t1_*)
 * @param context A TriggerContext object
 * @param moderatorName Optional username of the moderator who performed the action
 * @param existingSettings Optional pre-fetched {@link AppSettings} to avoid a redundant settings RPC
 */
async function processModAction(
  data: UserData | undefined,
  action: string,
  username: string,
  comment_id: string,
  context: TriggerContext,
  moderatorName?: string,
  existingSettings?: AppSettings
) {
  const isDelayed = !data;
  const byMod = moderatorName ? ` by u/${moderatorName}` : "";

  // `data` is only undefined when called by the `delayedModAction` Scheduler job.
  // Try loading the user data again to see if a related CommentSubmit trigger has
  // been processed. If `data` remains undefined, then the user is not tracked.
  // This can occur if the mod action targeted an older comment that was created
  // prior to installation of this app.
  if (!data) {
    data = await getUserData(username, context.redis);
    if (!data) {
      logger.scheduler.warn(
        `u/${username}: Skipped ${action}${byMod} on ${comment_id}, ` +
        `user not tracked after delayed processing`
      );
      return;
    }
  }

  if (data.comment_ids.length === 0) {
    logger.modaction.warn(`u/${username}: Skipped ${action}${byMod} on ${comment_id}, no comments tracked`);
    return;
  }

  if (!data.comment_ids.includes(comment_id)) {
    logger.modaction.warn(`u/${username}: Skipped ${action}${byMod} on ${comment_id}, missing from tracked comments`);
    return;
  }

  const settings = existingSettings ?? (await getAppSettings(context.settings));
  const flag_ignored = parseIgnoredMods(settings.ignoredMods).size > 0 ? "*" : "";

  if (action === "removecomment" || action === "spamcomment") {
    if (!data.removed_comment_ids.includes(comment_id)) {
      if (isDelayed && (await isDelayedActionSuperseded(action, comment_id, username, byMod, context))) {
        return;
      }
      data.removed_comment_ids.push(comment_id); // Track comment
      data.removed_comment_ids = trimArray(data.removed_comment_ids);
      data.score = calculateScore(data, settings.numComments);
      data.numComments_for_score = settings.numComments;
      await storeRemovedComments(data, context.redis);
      logger.modaction.info(
        `u/${username}: ${action}${byMod} on ${comment_id} (comments=${data.comment_ids.length}, ` +
        `removed=${data.removed_comment_ids.length}${flag_ignored}, score=${formatLogScore(data.score)})`
      );
    } else {
      logger.modaction.debug(`u/${username}: Skipped ${action}${byMod} on ${comment_id}, already tracked in removed comments`);
    }
  }

  if (action === "approvecomment") {
    if (data.removed_comment_ids.includes(comment_id)) {
      if (isDelayed && (await isDelayedActionSuperseded(action, comment_id, username, byMod, context))) {
        return;
      }
      const index = data.removed_comment_ids.indexOf(comment_id);
      data.removed_comment_ids.splice(index, 1); // Stop tracking comment
      data.score = calculateScore(data, settings.numComments);
      data.numComments_for_score = settings.numComments;
      await storeRemovedComments(data, context.redis);
      logger.modaction.info(
        `u/${username}: ${action}${byMod} on ${comment_id} (comments=${data.comment_ids.length}, ` +
        `removed=${data.removed_comment_ids.length}${flag_ignored}, score=${formatLogScore(data.score)})`
      );
    } else {
      logger.modaction.debug(`u/${username}: Skipped ${action}${byMod} on ${comment_id}, not tracked as removed comment`);
    }
  }
}

/**
 * Relay Scheduler job for delayed mod action processing
 * @param event A ScheduledJobEvent object
 * @param context A JobContext object
 */
export async function onDelayedModAction(event: ScheduledJobEvent<JSONObject>, context: JobContext) {
  if (!event.data) {
    throw new Error('Missing `data` in onDelayedModAction');
  }

  const data = event.data as { [key: string]: string | undefined };
  if (!(data.action && data.username && data.comment_id)) {
    throw new Error('Improper `data` in onDelayedModAction');
  }

  const byMod = data.moderator ? ` by u/${data.moderator}` : "";
  logger.scheduler.debug(`u/${data.username}: Beginning delayed processing of ${data.action}${byMod} on ${data.comment_id}`);
  await processModAction(undefined, data.action, data.username, data.comment_id, context, data.moderator);
}

/**
 * Show current User Score for target author
 * @param event A MenuItemOnPressEvent object
 * @param context A Context object
 */
export async function showUserScore(event: MenuItemOnPressEvent, context: Context) {
  if (!event.targetId || !event.targetId.startsWith("t1_")) {
    throw new Error("Improper `event.targetId` in showUserScore");
  }

  try {
    const modUsername = (await context.reddit.getCurrentUsername()) ?? "unknown";

    const comment = await context.reddit.getCommentById(event.targetId);
    const username = comment.authorName;

    if (!username || username.toLowerCase() === "[deleted]") {
      context.ui.showToast({
        appearance: "neutral",
        text: "User Score unavailable (comment author is deleted)",
      });
      logger.app.info(`u/${modUsername} requested score on ${event.targetId} (Author deleted)`);
      return;
    }

    if (isIgnoredSystemUser(username, comment.subredditName, context.appSlug)) {
      context.ui.showToast({
        appearance: "neutral",
        text: `User Score not tracked for u/${username}`,
      });
      logger.app.info(`u/${modUsername} requested u/${username} (System account ignored)`);
      return;
    }

    const data = await getUserData(username, context.redis);

    if (!data || data.comment_ids.length === 0) {
      context.ui.showToast({
        appearance: "neutral",
        text: `u/${username}: User Score not yet assigned (no tracked comments)`,
      });
      logger.app.info(`u/${modUsername} requested u/${username} (No tracked comments)`);
      return;
    }

    if (data.comment_ids.length < MIN_NUM_COMMENTS) {
      context.ui.showToast({
        appearance: "neutral",
        text: `u/${username}: User Score not yet assigned (only ${data.comment_ids.length} ` +
              `tracked comment${data.comment_ids.length > 1 ? 's' : ''})`,
      });
      logger.app.info(
        `u/${modUsername} requested u/${username} (Insufficient history, ` +
        `only ${data.comment_ids.length} tracked comment` +
        `${data.comment_ids.length > 1 ? 's' : ''})`
      );
      return;
    }

    // Recalculate score if app settings changed or stored score is uninitialized
    const settings = await getAppSettings(context.settings);
    if (settings.numComments !== data.numComments_for_score || data.score < 0) {
      data.score = calculateScore(data, settings.numComments);
      data.numComments_for_score = settings.numComments;
      await storeScore(data, context.redis);
      logger.app.debug(`u/${username}: Recalculated score (score=${formatLogScore(data.score)})`);
    }

    const score_fmt = formatScore(data.score, 2);
    const num_recent_comments = Math.min(data.comment_ids.length, settings.numComments);
    const num_recent_removed = Math.round(num_recent_comments * data.score);
    const hasIgnoredMods = parseIgnoredMods(settings.ignoredMods).size > 0;
    const flag_ignored = hasIgnoredMods ? "*" : "";
    const msg_ignored = hasIgnoredMods ? "; some mods ignored" : "";

    context.ui.showToast({
      appearance: "neutral",
      text: `u/${username}: User Score ${score_fmt} (${num_recent_removed}${flag_ignored} of ` +
            `${num_recent_comments} recent comments removed${msg_ignored})`,
    });
    logger.app.info(`u/${modUsername} requested u/${username} (score=${score_fmt})`);
  } catch (e) {
    logger.app.error(`Error retrieving User Score for ${event.targetId}`, e);
    context.ui.showToast({
      appearance: "neutral",
      text: "Error retrieving User Score!",
    });
  }
}

/**
 * Generates a report summarizing all tracked users and sends message
 * to subreddit via Modmail
 * @param _event A MenuItemOnPressEvent object
 * @param context A Context object
 */
export async function generateReport(_event: MenuItemOnPressEvent, context: Context) {
  const startTime = Date.now();
  try {
    const currentUser = (await context.reddit.getCurrentUsername()) ?? "unknown";
    const subreddit = await context.reddit.getCurrentSubreddit();
    logger.report.info(`u/${currentUser} requested a report for r/${subreddit.name}`);

    const settings = await getAppSettings(context.settings);
    const histogram = await getHistogram(context.redis);

    if (histogram.count === 0) {
      context.ui.showToast({
        appearance: "neutral",
        text: "No tracked users!",
      });
      logger.report.warn(`No tracked users in r/${subreddit.name}; skipping report`);
      return;
    }

    const body = buildReportMarkdown(histogram, settings, subreddit.name, currentUser);

    await context.reddit.modMail.createModInboxConversation({
      subredditId: subreddit.id,
      subject: "User Scorer Report",
      bodyMarkdown: body,
    });
    logger.report.info(`Sent report modmail for r/${subreddit.name} (${Date.now() - startTime}ms total)`);
    context.ui.showToast({
      appearance: "success",
      text: "Check Modmail for the report!",
    });
  } catch (e) {
    logger.report.error("Error generating report", e);
    context.ui.showToast({
      appearance: "neutral",
      text: "Error generating report!",
    });
  }
}
