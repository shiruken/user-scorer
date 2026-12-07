import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DELAY_MODACTION_BY,
  HISTOGRAM_MAX_BAR_LENGTH,
  MAX_ITEMS,
  SCORE_PLACEHOLDER,
  USERS_KEY,
} from "./constants.js";
import {
  generateReport,
  onCommentSubmit,
  onDelayedModAction,
  onModAction,
  showUserScore,
} from "./handlers.js";
import type {
  Context,
  JobContext,
  JSONObject,
  MenuItemOnPressEvent,
  ScheduledJobEvent,
  TriggerContext,
} from "@devvit/public-api";
import type { CommentSubmit, ModAction } from "@devvit/protos";
import type { AppSettings, UserData } from "./types.js";

const DEFAULT_SETTINGS: AppSettings = {
  numComments: 10,
  reportComments: true,
  reportThreshold: 0.4,
  removeComments: false,
  removeThreshold: 0.6,
  ignoredMods: "",
};

function makeHashFromUserData(data: UserData): Record<string, string> {
  return {
    id: data.id,
    name: data.name,
    comment_ids: JSON.stringify(data.comment_ids),
    removed_comment_ids: JSON.stringify(data.removed_comment_ids),
    score: `${data.score}`,
    numComments_for_score: `${data.numComments_for_score}`,
  };
}

function makeMockCommentAPI(overrides: Record<string, unknown> = {}) {
  return {
    id: "t1_new",
    authorName: "testuser",
    removed: false,
    spam: false,
    remove: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

interface MockContextOptions {
  settings?: Partial<AppSettings>;
  userHashes?: Record<string, Record<string, string>>;
  commentAPI?: ReturnType<typeof makeMockCommentAPI>;
  currentUser?: { username: string };
  currentUsername?: string;
  subreddit?: { id: string; name: string };
  zRangeImpl?: (key: string, min: number, max: number) => Promise<Array<{ member: string; score: number }>>;
  zCardValue?: number;
}

function createMockContext(options: MockContextOptions = {}) {
  const appSettings: AppSettings = { ...DEFAULT_SETTINGS, ...options.settings };
  const store: Record<string, Record<string, string>> = {};
  for (const [k, v] of Object.entries(options.userHashes ?? {})) {
    store[k] = { ...v };
  }

  const commentAPI = options.commentAPI ?? makeMockCommentAPI();
  const subreddit = options.subreddit ?? { id: "t5_sub1", name: "testsub" };

  const redis = {
    hSet: vi.fn().mockImplementation(async (key: string, fields: Record<string, string>) => {
      store[key] = { ...(store[key] ?? {}), ...fields };
      return Object.keys(fields).length;
    }),
    hGetAll: vi.fn().mockImplementation(async (key: string) => {
      return store[key] ? { ...store[key] } : {};
    }),
    zAdd: vi.fn().mockResolvedValue(1),
    zRange: vi
      .fn()
      .mockImplementation(options.zRangeImpl ?? (async () => [])),
    zCard: vi.fn().mockResolvedValue(options.zCardValue ?? 0),
  };

  const reddit = {
    getCommentById: vi.fn().mockResolvedValue(commentAPI),
    report: vi.fn().mockResolvedValue(undefined),
    getCurrentUser: vi.fn().mockResolvedValue(options.currentUser ?? { username: "mod1" }),
    getCurrentUsername: vi.fn().mockResolvedValue(options.currentUsername ?? "mod1"),
    getCurrentSubreddit: vi.fn().mockResolvedValue(subreddit),
    modMail: {
      createModInboxConversation: vi.fn().mockResolvedValue("conv_123"),
    },
  };

  const settings = {
    getAll: vi.fn().mockResolvedValue(appSettings),
  };

  const scheduler = {
    runJob: vi.fn().mockResolvedValue("job_123"),
  };

  const ui = {
    showToast: vi.fn(),
  };

  const context = {
    redis,
    reddit,
    settings,
    scheduler,
    ui,
  } as unknown as TriggerContext & Context & JobContext;

  return { context, redis, reddit, settings, scheduler, ui, commentAPI, store };
}

function makeCommentSubmitEvent(overrides: Partial<CommentSubmit> = {}): CommentSubmit {
  return {
    comment: { id: "t1_new" },
    author: { id: "t2_user1", name: "testuser" },
    subreddit: { id: "t5_sub1", name: "testsub" },
    ...overrides,
  } as CommentSubmit;
}

function makeModActionEvent(overrides: Partial<ModAction> = {}): ModAction {
  return {
    action: "removecomment",
    targetComment: { id: "t1_1" },
    targetUser: { id: "t2_user1", name: "testuser" },
    moderator: { id: "t2_mod1", name: "mod1" },
    subreddit: { id: "t5_sub1", name: "testsub" },
    ...overrides,
  } as ModAction;
}

describe("handlers", () => {
  beforeEach(() => {
    vi.spyOn(console, "debug").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("onCommentSubmit", () => {
    it("throws when comment or author is missing", async () => {
      const { context } = createMockContext();

      await expect(
        onCommentSubmit(makeCommentSubmitEvent({ comment: undefined }), context)
      ).rejects.toThrow("Missing `comment` in onCommentSubmit");

      await expect(
        onCommentSubmit(makeCommentSubmitEvent({ author: undefined }), context)
      ).rejects.toThrow("Missing `user` in onCommentSubmit");
    });

    it("ignores comments from AutoModerator and subreddit ModTeam account", async () => {
      const { context, redis } = createMockContext();

      await onCommentSubmit(
        makeCommentSubmitEvent({ author: { id: "t2_am", name: "AutoModerator" } as never }),
        context
      );
      await onCommentSubmit(
        makeCommentSubmitEvent({ author: { id: "t2_mt", name: "testsub-ModTeam" } as never }),
        context
      );

      expect(redis.hGetAll).not.toHaveBeenCalled();
      expect(redis.hSet).not.toHaveBeenCalled();
    });

    it("initializes new user, skips actioning for insufficient history, and stores comment", async () => {
      const { context, redis, reddit } = createMockContext();

      await onCommentSubmit(makeCommentSubmitEvent(), context);

      expect(reddit.getCommentById).not.toHaveBeenCalled();
      expect(redis.hSet).toHaveBeenCalledWith("testuser", {
        comment_ids: '["t1_new"]',
        score: `${SCORE_PLACEHOLDER}`,
        numComments_for_score: "10",
      });
      expect(redis.zAdd).toHaveBeenLastCalledWith(USERS_KEY, {
        member: "testuser",
        score: SCORE_PLACEHOLDER,
      });
    });

    it("skips comments that are already tracked", async () => {
      const existing: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_new"],
        removed_comment_ids: [],
        score: SCORE_PLACEHOLDER,
        numComments_for_score: 10,
      };
      const { context, redis, settings } = createMockContext({
        userHashes: { testuser: makeHashFromUserData(existing) },
      });

      await onCommentSubmit(makeCommentSubmitEvent(), context);

      expect(settings.getAll).not.toHaveBeenCalled();
      expect(redis.hSet).not.toHaveBeenCalled();
    });

    it("logs error and skips actions when both reportComments and removeComments are disabled", async () => {
      const existing: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5"],
        removed_comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5"],
        score: 1,
        numComments_for_score: 10,
      };
      const { context, reddit, redis } = createMockContext({
        settings: { reportComments: false, removeComments: false },
        userHashes: { testuser: makeHashFromUserData(existing) },
      });

      await onCommentSubmit(makeCommentSubmitEvent(), context);

      expect(console.warn).toHaveBeenCalledWith(
        "[comment] No actions are enabled in app Installation Settings"
      );
      expect(reddit.getCommentById).not.toHaveBeenCalled();
      // Comment is still tracked
      expect(redis.hSet).toHaveBeenCalled();
    });

    it("does not fetch comment when score is below both thresholds", async () => {
      const existing: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5"],
        removed_comment_ids: ["t1_1"],
        score: 0.2,
        numComments_for_score: 10,
      };
      const { context, reddit } = createMockContext({
        settings: { reportComments: true, reportThreshold: 0.4, removeComments: true, removeThreshold: 0.6 },
        userHashes: { testuser: makeHashFromUserData(existing) },
      });

      await onCommentSubmit(makeCommentSubmitEvent(), context);

      expect(reddit.getCommentById).not.toHaveBeenCalled();
      expect(reddit.report).not.toHaveBeenCalled();
    });

    it("reports comment when reportComments is enabled and score >= reportThreshold", async () => {
      const existing: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5"],
        removed_comment_ids: ["t1_1", "t1_2"],
        score: 0.4,
        numComments_for_score: 10,
      };
      const { context, reddit, commentAPI } = createMockContext({
        settings: { reportComments: true, reportThreshold: 0.4, removeComments: false },
        userHashes: { testuser: makeHashFromUserData(existing) },
      });

      await onCommentSubmit(makeCommentSubmitEvent(), context);

      expect(reddit.getCommentById).toHaveBeenCalledWith("t1_new");
      expect(reddit.report).toHaveBeenCalledWith(commentAPI, {
        reason: "Bad User Score (0.4: 2 of 5 recent comments removed)",
      });
      expect(commentAPI.remove).not.toHaveBeenCalled();
    });

    it("appends asterisk to report reason when ignoredMods is set", async () => {
      const existing: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5"],
        removed_comment_ids: ["t1_1", "t1_2", "t1_3"],
        score: 0.6,
        numComments_for_score: 10,
      };
      const { context, reddit, commentAPI } = createMockContext({
        settings: {
          reportComments: true,
          reportThreshold: 0.4,
          removeComments: false,
          ignoredMods: "AutoModerator",
        },
        userHashes: { testuser: makeHashFromUserData(existing) },
      });

      await onCommentSubmit(makeCommentSubmitEvent(), context);

      expect(reddit.report).toHaveBeenCalledWith(commentAPI, {
        reason: "Bad User Score (0.6: 3* of 5 recent comments removed)",
      });
    });

    it("removes comment when removeComments is enabled and score >= removeThreshold", async () => {
      const existing: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5"],
        removed_comment_ids: ["t1_1", "t1_2", "t1_3"],
        score: 0.6,
        numComments_for_score: 10,
      };
      const { context, reddit, commentAPI } = createMockContext({
        settings: {
          reportComments: true,
          reportThreshold: 0.4,
          removeComments: true,
          removeThreshold: 0.6,
        },
        userHashes: { testuser: makeHashFromUserData(existing) },
      });

      await onCommentSubmit(makeCommentSubmitEvent(), context);

      expect(reddit.report).toHaveBeenCalledTimes(1);
      expect(commentAPI.remove).toHaveBeenCalledTimes(1);
    });

    it("skips removing comment if already marked removed and spam", async () => {
      const existing: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5"],
        removed_comment_ids: ["t1_1", "t1_2", "t1_3"],
        score: 0.6,
        numComments_for_score: 10,
      };
      const commentAPI = makeMockCommentAPI({ removed: true, spam: true });
      const { context } = createMockContext({
        settings: { reportComments: false, removeComments: true, removeThreshold: 0.6 },
        userHashes: { testuser: makeHashFromUserData(existing) },
        commentAPI,
      });

      await onCommentSubmit(makeCommentSubmitEvent(), context);

      expect(commentAPI.remove).not.toHaveBeenCalled();
    });

    it("recalculates score before actioning when numComments setting changed", async () => {
      // Last 5 comments have 0 removals, but older 5 had 4 removals -> stored score for 10 was 0.4
      const existing: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5", "t1_6", "t1_7", "t1_8", "t1_9", "t1_10"],
        removed_comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4"],
        score: 0.4,
        numComments_for_score: 10,
      };
      const { context, reddit } = createMockContext({
        settings: { numComments: 5, reportComments: true, reportThreshold: 0.4 },
        userHashes: { testuser: makeHashFromUserData(existing) },
      });

      await onCommentSubmit(makeCommentSubmitEvent(), context);

      // Recalculated score for last 5 is 0.0, so it must NOT report
      expect(reddit.getCommentById).not.toHaveBeenCalled();
      expect(reddit.report).not.toHaveBeenCalled();
    });

    it("handles report and remove errors gracefully and still tracks the comment", async () => {
      const existing: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5"],
        removed_comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4"],
        score: 0.8,
        numComments_for_score: 10,
      };
      const commentAPI = makeMockCommentAPI({
        remove: vi.fn().mockRejectedValue(new Error("remove failed")),
      });
      const { context, reddit, redis } = createMockContext({
        settings: {
          reportComments: true,
          reportThreshold: 0.4,
          removeComments: true,
          removeThreshold: 0.6,
        },
        userHashes: { testuser: makeHashFromUserData(existing) },
        commentAPI,
      });
      reddit.report.mockRejectedValue(new Error("report failed"));

      await expect(onCommentSubmit(makeCommentSubmitEvent(), context)).resolves.toBeUndefined();
      expect(console.error).toHaveBeenCalledWith(
        "[comment] u/testuser: Error reporting t1_new",
        expect.any(Error)
      );
      expect(console.error).toHaveBeenCalledWith(
        "[comment] u/testuser: Error removing t1_new",
        expect.any(Error)
      );
      expect(redis.hSet).toHaveBeenCalled();
    });

    it("trims tracked comments when exceeding MAX_ITEMS", async () => {
      const fullIds = Array.from({ length: MAX_ITEMS }, (_, i) => `t1_${i}`);
      const existing: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: fullIds,
        removed_comment_ids: [],
        score: 0,
        numComments_for_score: 10,
      };
      const { context, store } = createMockContext({
        userHashes: { testuser: makeHashFromUserData(existing) },
      });

      await onCommentSubmit(makeCommentSubmitEvent({ comment: { id: "t1_overflow" } as never }), context);

      const savedIds = JSON.parse(store.testuser.comment_ids) as string[];
      expect(savedIds).toHaveLength(MAX_ITEMS);
      expect(savedIds[0]).toBe("t1_1");
      expect(savedIds[savedIds.length - 1]).toBe("t1_overflow");
    });
  });

  describe("onModAction", () => {
    it("throws when action, targetComment, targetUser, or moderator is missing", async () => {
      const { context } = createMockContext();

      await expect(
        onModAction(makeModActionEvent({ action: undefined }), context)
      ).rejects.toThrow("Missing `action` in onModAction");

      await expect(
        onModAction(makeModActionEvent({ targetComment: undefined }), context)
      ).rejects.toThrow("Missing `comment` in onModAction");

      await expect(
        onModAction(makeModActionEvent({ targetUser: undefined }), context)
      ).rejects.toThrow("Missing `user` in onModAction");

      await expect(
        onModAction(makeModActionEvent({ moderator: undefined }), context)
      ).rejects.toThrow("Missing `moderator` in onModAction");
    });

    it("ignores non-comment removal/approval mod actions", async () => {
      const { context, redis } = createMockContext();

      await onModAction(makeModActionEvent({ action: "removelink" }), context);
      await onModAction(makeModActionEvent({ action: "banuser" }), context);

      expect(redis.hGetAll).not.toHaveBeenCalled();
    });

    it("ignores actions targeting AutoModerator, ModTeam, or [deleted]", async () => {
      const { context, redis } = createMockContext();

      for (const name of ["AutoModerator", "testsub-ModTeam", "[deleted]"]) {
        await onModAction(
          makeModActionEvent({ targetUser: { id: "t2_x", name } as never }),
          context
        );
      }

      expect(redis.hGetAll).not.toHaveBeenCalled();
    });

    it("skips actions by moderators listed in ignoredMods (case-insensitive, stripping u/ prefixes)", async () => {
      const { context, redis } = createMockContext({
        settings: { ignoredMods: " u/AutoModerator , /u/BotMod, AnotherMod " },
      });

      await onModAction(
        makeModActionEvent({ moderator: { id: "t2_m", name: "botmod" } as never }),
        context
      );

      expect(redis.hGetAll).not.toHaveBeenCalled();
    });

    it("schedules delayedModAction when user/comment is untracked and mod is AutoModerator or reddit", async () => {
      const { context, scheduler } = createMockContext();

      for (const modName of ["AutoModerator", "reddit"]) {
        const before = Date.now();
        await onModAction(
          makeModActionEvent({
            action: "removecomment",
            moderator: { id: "t2_m", name: modName } as never,
          }),
          context
        );
        const after = Date.now();

        const lastCall = scheduler.runJob.mock.calls[scheduler.runJob.mock.calls.length - 1]?.[0];
        expect(lastCall.name).toBe("delayedModAction");
        expect(lastCall.data).toEqual({
          action: "removecomment",
          username: "testuser",
          comment_id: "t1_1",
          moderator: modName,
        });
        expect(lastCall.runAt.getTime()).toBeGreaterThanOrEqual(before + DELAY_MODACTION_BY * 1000);
        expect(lastCall.runAt.getTime()).toBeLessThanOrEqual(after + DELAY_MODACTION_BY * 1000);
      }
    });

    it("logs debug skip without scheduling when user/comment is untracked and mod is a human moderator", async () => {
      const { context, scheduler } = createMockContext();

      await onModAction(makeModActionEvent(), context);

      expect(scheduler.runJob).not.toHaveBeenCalled();
      expect(console.debug).toHaveBeenCalledWith(
        "[debug] [modaction] u/testuser: Skipped removecomment on t1_1 by u/mod1, user or comment not tracked"
      );
    });

    it("tracks comment removal on removecomment and spamcomment and recalculates score", async () => {
      const existing: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5"],
        removed_comment_ids: [],
        score: 0,
        numComments_for_score: 10,
      };
      const { context, store, redis } = createMockContext({
        settings: { ignoredMods: "AutoModerator" },
        userHashes: { testuser: makeHashFromUserData(existing) },
      });

      await onModAction(makeModActionEvent({ action: "removecomment", targetComment: { id: "t1_1" } as never }), context);
      expect(JSON.parse(store.testuser.removed_comment_ids)).toEqual(["t1_1"]);
      expect(Number(store.testuser.score)).toBe(0.2);
      expect(console.log).toHaveBeenCalledWith(
        "[modaction] u/testuser: removecomment by u/mod1 on t1_1 (comments=5, removed=1*, score=0.2)"
      );

      await onModAction(makeModActionEvent({ action: "spamcomment", targetComment: { id: "t1_2" } as never }), context);
      expect(JSON.parse(store.testuser.removed_comment_ids)).toEqual(["t1_1", "t1_2"]);
      expect(Number(store.testuser.score)).toBe(0.4);
      expect(redis.zAdd).toHaveBeenLastCalledWith(USERS_KEY, { member: "testuser", score: 0.4 });
    });

    it("skips duplicate removecomment when comment is already in removed_comment_ids", async () => {
      const existing: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5"],
        removed_comment_ids: ["t1_1"],
        score: 0.2,
        numComments_for_score: 10,
      };
      const { context, redis } = createMockContext({
        userHashes: { testuser: makeHashFromUserData(existing) },
      });

      await onModAction(makeModActionEvent({ action: "removecomment", targetComment: { id: "t1_1" } as never }), context);

      expect(redis.hSet).not.toHaveBeenCalled();
    });

    it("removes comment from removed_comment_ids on approvecomment and recalculates score", async () => {
      const existing: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5"],
        removed_comment_ids: ["t1_1", "t1_2"],
        score: 0.4,
        numComments_for_score: 10,
      };
      const { context, store } = createMockContext({
        userHashes: { testuser: makeHashFromUserData(existing) },
      });

      await onModAction(makeModActionEvent({ action: "approvecomment", targetComment: { id: "t1_1" } as never }), context);

      expect(JSON.parse(store.testuser.removed_comment_ids)).toEqual(["t1_2"]);
      expect(Number(store.testuser.score)).toBe(0.2);
    });

    it("skips approvecomment when comment is not tracked as removed", async () => {
      const existing: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5"],
        removed_comment_ids: [],
        score: 0,
        numComments_for_score: 10,
      };
      const { context, redis } = createMockContext({
        userHashes: { testuser: makeHashFromUserData(existing) },
      });

      await onModAction(makeModActionEvent({ action: "approvecomment", targetComment: { id: "t1_1" } as never }), context);

      expect(redis.hSet).not.toHaveBeenCalled();
    });
  });

  describe("onDelayedModAction", () => {
    it("throws when event.data is missing or incomplete", async () => {
      const { context } = createMockContext();

      await expect(
        onDelayedModAction({ name: "delayedModAction" } as ScheduledJobEvent<JSONObject>, context)
      ).rejects.toThrow("Missing `data` in onDelayedModAction");

      await expect(
        onDelayedModAction(
          { name: "delayedModAction", data: { action: "removecomment" } } as ScheduledJobEvent<JSONObject>,
          context
        )
      ).rejects.toThrow("Improper `data` in onDelayedModAction");
    });

    it("logs warning and returns if user is still not tracked, has no comments, or comment is untracked", async () => {
      const { context: ctxMissing, redis: redisMissing } = createMockContext();
      await onDelayedModAction(
        {
          name: "delayedModAction",
          data: { action: "removecomment", username: "ghost", comment_id: "t1_1" },
        },
        ctxMissing
      );
      expect(redisMissing.hSet).not.toHaveBeenCalled();
      expect(console.warn).toHaveBeenCalledWith(
        "[scheduler] u/ghost: Skipped removecomment on t1_1, user not tracked after delayed processing"
      );

      const emptyUser: UserData = {
        id: "t2_u",
        name: "emptyuser",
        comment_ids: [],
        removed_comment_ids: [],
        score: SCORE_PLACEHOLDER,
        numComments_for_score: 0,
      };
      const { context: ctxEmpty, redis: redisEmpty } = createMockContext({
        userHashes: { emptyuser: makeHashFromUserData(emptyUser) },
      });
      await onDelayedModAction(
        {
          name: "delayedModAction",
          data: { action: "removecomment", username: "emptyuser", comment_id: "t1_1" },
        },
        ctxEmpty
      );
      expect(redisEmpty.hSet).not.toHaveBeenCalled();
      expect(console.warn).toHaveBeenCalledWith(
        "[modaction] u/emptyuser: Skipped removecomment on t1_1, no comments tracked"
      );

      const otherCommentUser: UserData = {
        ...emptyUser,
        name: "otheruser",
        comment_ids: ["t1_other"],
      };
      const { context: ctxOther, redis: redisOther } = createMockContext({
        userHashes: { otheruser: makeHashFromUserData(otherCommentUser) },
      });
      await onDelayedModAction(
        {
          name: "delayedModAction",
          data: {
            action: "removecomment",
            username: "otheruser",
            comment_id: "t1_1",
            moderator: "AutoModerator",
          },
        },
        ctxOther
      );
      expect(redisOther.hSet).not.toHaveBeenCalled();
      expect(console.warn).toHaveBeenCalledWith(
        "[modaction] u/otheruser: Skipped removecomment by u/AutoModerator on t1_1, missing from tracked comments"
      );
    });

    it("processes delayed mod action once user and comment are tracked", async () => {
      const existing: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5"],
        removed_comment_ids: [],
        score: 0,
        numComments_for_score: 10,
      };
      const { context, store } = createMockContext({
        userHashes: { testuser: makeHashFromUserData(existing) },
      });

      await onDelayedModAction(
        {
          name: "delayedModAction",
          data: { action: "removecomment", username: "testuser", comment_id: "t1_5" },
        },
        context
      );

      expect(JSON.parse(store.testuser.removed_comment_ids)).toEqual(["t1_5"]);
      expect(Number(store.testuser.score)).toBe(0.2);
    });
  });

  describe("showUserScore", () => {
    it("throws when targetId is missing or not a comment ID", async () => {
      const { context } = createMockContext();

      await expect(
        showUserScore({ targetId: "" } as MenuItemOnPressEvent, context)
      ).rejects.toThrow("Improper `event.targetId` in showUserScore");

      await expect(
        showUserScore({ targetId: "t3_post1" } as MenuItemOnPressEvent, context)
      ).rejects.toThrow("Improper `event.targetId` in showUserScore");
    });

    it("shows unassigned toast when user has no tracked comments", async () => {
      const { context, ui } = createMockContext();

      await showUserScore({ targetId: "t1_abc" } as MenuItemOnPressEvent, context);

      expect(ui.showToast).toHaveBeenCalledWith(
        "User Score not yet assigned (No tracked comments)"
      );
    });

    it("shows insufficient history toast with singular and plural grammar", async () => {
      const oneComment: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1"],
        removed_comment_ids: [],
        score: SCORE_PLACEHOLDER,
        numComments_for_score: 10,
      };
      const { context: ctx1, ui: ui1 } = createMockContext({
        userHashes: { testuser: makeHashFromUserData(oneComment) },
      });

      await showUserScore({ targetId: "t1_1" } as MenuItemOnPressEvent, ctx1);
      expect(ui1.showToast).toHaveBeenCalledWith(
        "User Score not yet assigned (Only 1 tracked comment)"
      );

      const threeComments: UserData = {
        ...oneComment,
        comment_ids: ["t1_1", "t1_2", "t1_3"],
      };
      const { context: ctx3, ui: ui3 } = createMockContext({
        userHashes: { testuser: makeHashFromUserData(threeComments) },
      });

      await showUserScore({ targetId: "t1_1" } as MenuItemOnPressEvent, ctx3);
      expect(ui3.showToast).toHaveBeenCalledWith(
        "User Score not yet assigned (Only 3 tracked comments)"
      );
    });

    it("shows formatted score toast with and without ignoredMods note", async () => {
      const existing: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5"],
        removed_comment_ids: ["t1_1", "t1_2"],
        score: 0.4,
        numComments_for_score: 10,
      };

      const { context: ctxPlain, ui: uiPlain } = createMockContext({
        userHashes: { testuser: makeHashFromUserData(existing) },
      });
      await showUserScore({ targetId: "t1_1" } as MenuItemOnPressEvent, ctxPlain);
      expect(uiPlain.showToast).toHaveBeenCalledWith(
        "User Score: 0.4 (2 of 5 recent comments removed)"
      );

      const { context: ctxIgnored, ui: uiIgnored } = createMockContext({
        settings: { ignoredMods: "AutoModerator" },
        userHashes: { testuser: makeHashFromUserData(existing) },
      });
      await showUserScore({ targetId: "t1_1" } as MenuItemOnPressEvent, ctxIgnored);
      expect(uiIgnored.showToast).toHaveBeenCalledWith(
        "User Score: 0.4 (2* of 5 recent comments removed; actions by some mods excluded)"
      );
    });

    it("recalculates and persists score when numComments setting changed", async () => {
      const existing: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5", "t1_6", "t1_7", "t1_8", "t1_9", "t1_10"],
        removed_comment_ids: ["t1_1", "t1_10"],
        score: 0.2,
        numComments_for_score: 10,
      };
      const { context, redis, ui } = createMockContext({
        settings: { numComments: 5 },
        userHashes: { testuser: makeHashFromUserData(existing) },
      });

      await showUserScore({ targetId: "t1_10" } as MenuItemOnPressEvent, context);

      expect(redis.hSet).toHaveBeenCalledWith("testuser", { score: "0.2" });
      expect(redis.zAdd).toHaveBeenCalledWith(USERS_KEY, { member: "testuser", score: 0.2 });
      expect(ui.showToast).toHaveBeenCalledWith(
        "User Score: 0.2 (1 of 5 recent comments removed)"
      );
    });
  });

  describe("generateReport", () => {
    it("shows toast and does not send modmail when there are no tracked users", async () => {
      const { context, reddit, ui } = createMockContext();

      await generateReport({} as MenuItemOnPressEvent, context);

      expect(ui.showToast).toHaveBeenCalledWith("No tracked users!");
      expect(reddit.modMail.createModInboxConversation).not.toHaveBeenCalled();
    });

    it("sends formatted modmail report with 1:1 histogram bars and settings summary", async () => {
      const { context, reddit, ui } = createMockContext({
        settings: {
          numComments: 10,
          reportComments: true,
          reportThreshold: 0.4,
          removeComments: true,
          removeThreshold: 0.8,
          ignoredMods: "AutoModerator",
        },
        zRangeImpl: async (_key, min, max) => {
          if (min === -1 && max === -1) return [{ member: "u0", score: -1 }];
          if (min === 0 && max === 0) return [{ member: "u1", score: 0 }];
          if (min === 1 && max === 1) return [{ member: "u4", score: 1 }];
          return [
            { member: "u2", score: 0.2 },
            { member: "u3", score: 0.5 },
          ];
        },
        zCardValue: 5,
      });

      await generateReport({} as MenuItemOnPressEvent, context);

      expect(reddit.modMail.createModInboxConversation).toHaveBeenCalledTimes(1);
      const args = reddit.modMail.createModInboxConversation.mock.calls[0][0];
      expect(args.subredditId).toBe("t5_sub1");
      expect(args.subject).toBe("User Scorer Report");
      expect(args.bodyMarkdown).toContain("* Tracked Users: 5\n");
      expect(args.bodyMarkdown).toContain("* Unscored Users: 1\n");
      expect(args.bodyMarkdown).toContain("* Scored Users: 4\n");
      expect(args.bodyMarkdown).toContain("x = 0.0 | -- Not Shown -- (1)");
      expect(args.bodyMarkdown).toContain("0.1 < x ≤ 0.2 |* (1)");
      expect(args.bodyMarkdown).toContain("x = 1.0 |* (1)");
      expect(args.bodyMarkdown).toContain("* Comment Reporting: Enabled (0.4 threshold)");
      expect(args.bodyMarkdown).toContain("* Comment Removal: Enabled (0.8 threshold)");
      expect(args.bodyMarkdown).toContain("* Ignored Moderators: AutoModerator");
      expect(args.bodyMarkdown).toContain("https://developers.reddit.com/r/testsub/apps/user-scorer");
      expect(args.bodyMarkdown).toContain("Report requested by u/mod1.");
      expect(ui.showToast).toHaveBeenCalledWith("Check Modmail for the report!");
    });

    it("scales histogram bars proportionally when max bin exceeds HISTOGRAM_MAX_BAR_LENGTH and flags incomplete data", async () => {
      const manyOnes = Array.from({ length: HISTOGRAM_MAX_BAR_LENGTH * 2 }, (_, i) => ({
        member: `one_${i}`,
        score: 1,
      }));
      const halfBucket = Array.from({ length: HISTOGRAM_MAX_BAR_LENGTH }, (_, i) => ({
        member: `mid_${i}`,
        score: 0.5,
      }));
      const { context, reddit } = createMockContext({
        settings: {
          reportComments: false,
          removeComments: false,
          ignoredMods: "",
        },
        zRangeImpl: async (_key, min, max) => {
          if (min === 1 && max === 1) return [...manyOnes];
          if (min === 0.00001) return [...halfBucket];
          return [];
        },
        zCardValue: manyOnes.length + halfBucket.length + 10, // Mismatch -> incomplete
      });

      await generateReport({} as MenuItemOnPressEvent, context);

      const body = reddit.modMail.createModInboxConversation.mock.calls[0][0].bodyMarkdown as string;
      expect(body).toContain("(**Warning! Failed to process all users**)");
      expect(body).toContain(`x = 1.0 |${"*".repeat(HISTOGRAM_MAX_BAR_LENGTH)} (${manyOnes.length})`);
      expect(body).toContain(
        `0.4 < x ≤ 0.5 |${"*".repeat(HISTOGRAM_MAX_BAR_LENGTH / 2)} (${halfBucket.length})`
      );
      expect(body).toContain("* Comment Reporting: Disabled");
      expect(body).toContain("* Comment Removal: Disabled");
      expect(body).toContain("* Ignored Moderators: None");
    });

    it("renders 'No scored users' in modmail when tracked users only have unassigned or zero scores", async () => {
      const { context, reddit, ui } = createMockContext({
        zRangeImpl: async (_key, min, max) => {
          if (min === -1 && max === -1) return [{ member: "u0", score: -1 }];
          if (min === 0 && max === 0) return [{ member: "u1", score: 0 }];
          return [];
        },
        zCardValue: 2,
      });

      await generateReport({} as MenuItemOnPressEvent, context);

      const body = reddit.modMail.createModInboxConversation.mock.calls[0][0].bodyMarkdown as string;
      expect(body).toContain("* Tracked Users: 2\n");
      expect(body).toContain("    No scored users\n");
      expect(body).not.toContain("* Mean Score:");
      expect(ui.showToast).toHaveBeenCalledWith("Check Modmail for the report!");
    });

    it("shows error toast when sending report modmail fails", async () => {
      const { context, reddit, ui } = createMockContext({
        zRangeImpl: async (_key, min, max) => {
          if (min === 1 && max === 1) return [{ member: "u1", score: 1 }];
          return [];
        },
        zCardValue: 1,
      });
      reddit.modMail.createModInboxConversation.mockRejectedValue(new Error("modmail failed"));

      await generateReport({} as MenuItemOnPressEvent, context);

      expect(console.error).toHaveBeenCalledWith(
        "[report] Error sending report modmail",
        expect.any(Error)
      );
      expect(ui.showToast).toHaveBeenCalledWith("Error generating report!");
    });
  });
});
