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
  filterComments: false,
  filterThreshold: 0.5,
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
    body: "comment body",
    subredditName: "testsub",
    removed: false,
    spam: false,
    approved: false,
    remove: vi.fn().mockResolvedValue(undefined),
    addRemovalNote: vi.fn().mockResolvedValue(undefined),
    filter: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

interface MockContextOptions {
  settings?: Partial<AppSettings>;
  userHashes?: Record<string, Record<string, string>>;
  commentAPI?: ReturnType<typeof makeMockCommentAPI>;
  currentUsername?: string | undefined;
  subreddit?: { id: string; name: string };
  appSlug?: string;
  sortedUsers?: Array<{ member: string; score: number }>;
  zCardOverride?: number;
  zRangeOverride?: (key: string, start: number, stop: number) => Promise<Array<{ member: string; score: number }>>;
}

function createMockContext(options: MockContextOptions = {}) {
  const appSettings: AppSettings = { ...DEFAULT_SETTINGS, ...options.settings };
  const store: Record<string, Record<string, string>> = {};
  for (const [k, v] of Object.entries(options.userHashes ?? {})) {
    store[k] = { ...v };
  }

  const sortedUsers = [...(options.sortedUsers ?? [])].sort((a, b) => a.score - b.score);
  const commentAPI = options.commentAPI ?? makeMockCommentAPI();
  const subreddit = options.subreddit ?? { id: "t5_sub1", name: "testsub" };
  const currentUsername = "currentUsername" in options ? options.currentUsername : "mod1";

  const redis = {
    hSet: vi.fn().mockImplementation(async (key: string, fields: Record<string, string>) => {
      store[key] = { ...(store[key] ?? {}), ...fields };
      return Object.keys(fields).length;
    }),
    hGetAll: vi.fn().mockImplementation(async (key: string) => {
      return store[key] ? { ...store[key] } : {};
    }),
    zAdd: vi.fn().mockResolvedValue(1),
    zRange: vi.fn().mockImplementation(
      options.zRangeOverride ??
        (async (_key: string, start: number, stop: number) => {
          const end = stop < 0 ? sortedUsers.length + stop : stop;
          return sortedUsers.slice(start, end + 1);
        })
    ),
    zCard: vi.fn().mockResolvedValue(options.zCardOverride ?? sortedUsers.length),
  };

  const reddit = {
    getCommentById: vi.fn().mockResolvedValue(commentAPI),
    report: vi.fn().mockResolvedValue(undefined),
    getCurrentUsername: vi.fn().mockResolvedValue(currentUsername),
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
    appSlug: options.appSlug ?? "user-scorer",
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
    targetComment: { id: "t1_1", createdAt: 0 },
    targetUser: { id: "t2_user1", name: "testuser" },
    moderator: { id: "t2_mod1", name: "mod1" },
    subreddit: { id: "t5_sub1", name: "testsub" },
    ...overrides,
  } as ModAction;
}

describe("handlers", () => {
  beforeEach(() => {
    vi.spyOn(console, "debug").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("onCommentSubmit", () => {
    it("warns and skips when comment or author is missing", async () => {
      const { context, redis } = createMockContext();

      await onCommentSubmit(makeCommentSubmitEvent({ comment: undefined }), context);
      expect(console.warn).toHaveBeenCalledWith(
        "[comment] Missing comment in CommentSubmit event; skipping"
      );

      await onCommentSubmit(makeCommentSubmitEvent({ author: undefined }), context);
      expect(console.warn).toHaveBeenCalledWith(
        "[comment] Missing author in CommentSubmit event on t1_new; skipping"
      );

      expect(redis.hGetAll).not.toHaveBeenCalled();
    });

    it("ignores comments from AutoModerator, ModTeam, [deleted], and the app account", async () => {
      const { context, redis } = createMockContext();

      for (const name of ["AutoModerator", "testsub-ModTeam", "[deleted]", "user-scorer"]) {
        await onCommentSubmit(
          makeCommentSubmitEvent({ author: { id: "t2_sys", name } as never }),
          context
        );
      }

      expect(redis.hGetAll).not.toHaveBeenCalled();
      expect(redis.hSet).not.toHaveBeenCalled();
    });

    it("initializes new user in a single hash write, skips actioning for insufficient history, and stores comment", async () => {
      const { context, redis, reddit } = createMockContext();

      await onCommentSubmit(makeCommentSubmitEvent(), context);

      expect(reddit.getCommentById).not.toHaveBeenCalled();
      expect(redis.hGetAll).toHaveBeenCalledTimes(1);
      expect(redis.hSet).toHaveBeenCalledTimes(1);
      expect(redis.hSet).toHaveBeenCalledWith("testuser", {
        id: "t2_user1",
        name: "testuser",
        comment_ids: '["t1_new"]',
        removed_comment_ids: "[]",
        score: `${SCORE_PLACEHOLDER}`,
        numComments_for_score: "10",
      });
      expect(redis.zAdd).toHaveBeenCalledTimes(1);
      expect(redis.zAdd).toHaveBeenCalledWith(USERS_KEY, {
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

    it("logs warning and skips actions when both reportComments and removeComments are disabled", async () => {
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
      expect(redis.hSet).toHaveBeenCalled();
    });

    it("does not fetch comment when score only exceeds a disabled action's threshold", async () => {
      const existing: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5"],
        removed_comment_ids: ["t1_1", "t1_2"],
        score: 0.4,
        numComments_for_score: 10,
      };
      const { context, reddit } = createMockContext({
        settings: {
          reportComments: false,
          reportThreshold: 0.2,
          removeComments: true,
          removeThreshold: 0.6,
        },
        userHashes: { testuser: makeHashFromUserData(existing) },
      });

      await onCommentSubmit(makeCommentSubmitEvent(), context);

      expect(reddit.getCommentById).not.toHaveBeenCalled();
      expect(reddit.report).not.toHaveBeenCalled();
    });

    it("reports comment with rounded removed count when reportComments is enabled and score >= reportThreshold", async () => {
      // 29 comments with 1 removed -> 29 * (1/29) = 0.9999999999999999 without Math.round
      const ids = Array.from({ length: 29 }, (_, i) => `t1_${i + 1}`);
      const existing: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ids,
        removed_comment_ids: ["t1_1"],
        score: 1 / 29,
        numComments_for_score: 50,
      };
      const { context, reddit, commentAPI } = createMockContext({
        settings: { numComments: 50, reportComments: true, reportThreshold: 0.01, removeComments: false },
        userHashes: { testuser: makeHashFromUserData(existing) },
      });

      await onCommentSubmit(makeCommentSubmitEvent(), context);

      expect(reddit.getCommentById).toHaveBeenCalledWith("t1_new");
      expect(reddit.report).toHaveBeenCalledWith(commentAPI, {
        reason: "Bad User Score (0.03: 1 of 29 recent comments removed)",
      });
      expect(commentAPI.remove).not.toHaveBeenCalled();
    });

    it("appends asterisk to report reason when ignoredMods has entries", async () => {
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

    it("removes comment without reporting or filtering when removeComments triggers", async () => {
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
          filterComments: true,
          filterThreshold: 0.5,
          removeComments: true,
          removeThreshold: 0.6,
        },
        userHashes: { testuser: makeHashFromUserData(existing) },
      });

      await onCommentSubmit(makeCommentSubmitEvent(), context);

      expect(reddit.report).not.toHaveBeenCalled();
      expect(commentAPI.filter).not.toHaveBeenCalled();
      expect(commentAPI.remove).toHaveBeenCalledTimes(1);
      expect(commentAPI.addRemovalNote).toHaveBeenCalledWith({
        reasonId: "",
        modNote: "Bad User Score (0.6: 3 of 5 recent comments removed)",
      });
    });

    it("logs error and still tracks comment when addRemovalNote fails after removal", async () => {
      const existing: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5"],
        removed_comment_ids: ["t1_1", "t1_2", "t1_3"],
        score: 0.6,
        numComments_for_score: 10,
      };
      const commentAPI = makeMockCommentAPI({
        addRemovalNote: vi.fn().mockRejectedValue(new Error("note failed")),
      });
      const { context, redis } = createMockContext({
        settings: { reportComments: false, removeComments: true, removeThreshold: 0.6 },
        userHashes: { testuser: makeHashFromUserData(existing) },
        commentAPI,
      });

      await expect(onCommentSubmit(makeCommentSubmitEvent(), context)).resolves.toBeUndefined();
      expect(commentAPI.remove).toHaveBeenCalledTimes(1);
      expect(console.error).toHaveBeenCalledWith(
        "[comment] u/testuser: Error adding removal note to t1_new",
        expect.any(Error)
      );
      expect(redis.hSet).toHaveBeenCalled();
    });

    it("filters comment to Mod Queue when filterComments is enabled and score >= filterThreshold", async () => {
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
          reportComments: false,
          filterComments: true,
          filterThreshold: 0.5,
          removeComments: false,
          ignoredMods: "AutoModerator",
        },
        userHashes: { testuser: makeHashFromUserData(existing) },
      });

      await onCommentSubmit(makeCommentSubmitEvent(), context);

      expect(reddit.report).not.toHaveBeenCalled();
      expect(commentAPI.remove).not.toHaveBeenCalled();
      expect(commentAPI.filter).toHaveBeenCalledWith({
        reason: "Bad User Score (0.6: 3* of 5 recent comments removed)",
      });
      expect(console.info).toHaveBeenCalledWith(
        "[comment] u/testuser: Filtered t1_new (score=0.6, comments=6, removed=3*)"
      );
    });

    it("prefers filter over report when both reportComments and filterComments trigger", async () => {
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
          filterComments: true,
          filterThreshold: 0.5,
          removeComments: true,
          removeThreshold: 0.8,
        },
        userHashes: { testuser: makeHashFromUserData(existing) },
      });

      await onCommentSubmit(makeCommentSubmitEvent(), context);

      expect(reddit.report).not.toHaveBeenCalled();
      expect(commentAPI.remove).not.toHaveBeenCalled();
      expect(commentAPI.filter).toHaveBeenCalledTimes(1);
    });

    it("skips reporting, filtering, and removing when comment is already removed, spam, approved, or deleted", async () => {
      const existing: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5"],
        removed_comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4"],
        score: 0.8,
        numComments_for_score: 10,
      };
      const allEnabled = {
        reportComments: true,
        reportThreshold: 0.4,
        filterComments: true,
        filterThreshold: 0.5,
        removeComments: true,
        removeThreshold: 0.6,
      };

      const cases: Array<{ label: string; overrides: Record<string, unknown> }> = [
        { label: "removed", overrides: { removed: true } },
        { label: "spam", overrides: { spam: true } },
        { label: "approved", overrides: { approved: true } },
        { label: "deleted", overrides: { authorName: "[deleted]", body: "[deleted]" } },
      ];

      for (const { label, overrides } of cases) {
        const commentAPI = makeMockCommentAPI(overrides);
        const { context, reddit, store } = createMockContext({
          settings: allEnabled,
          userHashes: { testuser: makeHashFromUserData(existing) },
          commentAPI,
        });

        await onCommentSubmit(makeCommentSubmitEvent(), context);

        expect(reddit.report).not.toHaveBeenCalled();
        expect(commentAPI.remove).not.toHaveBeenCalled();
        expect(commentAPI.filter).not.toHaveBeenCalled();
        expect(JSON.parse(store.testuser.comment_ids)).toContain("t1_new");
        expect(console.debug).toHaveBeenCalledWith(
          `[debug] [comment] u/testuser: t1_new is already ${label}, skipping actions`
        );
      }
    });

    it("still actions comments when only authorName or only body is [deleted]", async () => {
      const existing: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5"],
        removed_comment_ids: ["t1_1", "t1_2", "t1_3"],
        score: 0.6,
        numComments_for_score: 10,
      };

      // Deleted account with intact comment body
      const deletedAuthor = makeMockCommentAPI({ authorName: "[deleted]", body: "spam link" });
      const { context: ctx1, reddit: reddit1 } = createMockContext({
        settings: { reportComments: true, reportThreshold: 0.4 },
        userHashes: { testuser: makeHashFromUserData(existing) },
        commentAPI: deletedAuthor,
      });
      await onCommentSubmit(makeCommentSubmitEvent(), ctx1);
      expect(reddit1.report).toHaveBeenCalledTimes(1);

      // Active user literally commenting "[deleted]"
      const deletedBody = makeMockCommentAPI({ authorName: "testuser", body: "[deleted]" });
      const { context: ctx2, reddit: reddit2 } = createMockContext({
        settings: { reportComments: true, reportThreshold: 0.4 },
        userHashes: { testuser: makeHashFromUserData(existing) },
        commentAPI: deletedBody,
      });
      await onCommentSubmit(makeCommentSubmitEvent(), ctx2);
      expect(reddit2.report).toHaveBeenCalledTimes(1);
    });

    it("skips getCommentById and all actions when CommentSubmit event marks comment as spam or deleted", async () => {
      const existing: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5"],
        removed_comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4"],
        score: 0.8,
        numComments_for_score: 10,
      };

      for (const flag of ["spam", "deleted"] as const) {
        const { context, reddit, store } = createMockContext({
          settings: { reportComments: true, reportThreshold: 0.4, removeComments: true, removeThreshold: 0.6 },
          userHashes: { testuser: makeHashFromUserData(existing) },
        });

        await onCommentSubmit(
          makeCommentSubmitEvent({ comment: { id: "t1_new", [flag]: true } as never }),
          context
        );

        expect(reddit.getCommentById).not.toHaveBeenCalled();
        expect(reddit.report).not.toHaveBeenCalled();
        expect(JSON.parse(store.testuser.comment_ids)).toContain("t1_new");
        expect(console.debug).toHaveBeenCalledWith(
          `[debug] [comment] u/testuser: t1_new is already ${flag}, skipping actions`
        );
      }
    });

    it("persists comment tracking before calling Reddit API and survives getCommentById errors", async () => {
      const existing: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5"],
        removed_comment_ids: ["t1_1", "t1_2", "t1_3"],
        score: 0.6,
        numComments_for_score: 10,
      };
      const callOrder: string[] = [];
      const { context, redis, reddit, store } = createMockContext({
        settings: { reportComments: true, reportThreshold: 0.4 },
        userHashes: { testuser: makeHashFromUserData(existing) },
      });
      const origHSet = redis.hSet.getMockImplementation()!;
      redis.hSet.mockImplementation(async (key: string, fields: Record<string, string>) => {
        callOrder.push("hSet");
        return origHSet(key, fields);
      });
      reddit.getCommentById.mockImplementation(async () => {
        callOrder.push("getCommentById");
        throw new Error("not found");
      });

      await expect(onCommentSubmit(makeCommentSubmitEvent(), context)).resolves.toBeUndefined();

      expect(callOrder).toEqual(["hSet", "getCommentById"]);
      expect(JSON.parse(store.testuser.comment_ids)).toContain("t1_new");
      expect(console.error).toHaveBeenCalledWith(
        "[comment] u/testuser: Error fetching t1_new",
        expect.any(Error)
      );
    });

    it("self-heals negative placeholder score when user already has sufficient history", async () => {
      const corrupted: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5"],
        removed_comment_ids: ["t1_1", "t1_2", "t1_3"],
        score: SCORE_PLACEHOLDER,
        numComments_for_score: 10,
      };
      const { context, reddit, commentAPI } = createMockContext({
        settings: { numComments: 10, reportComments: true, reportThreshold: 0.4 },
        userHashes: { testuser: makeHashFromUserData(corrupted) },
      });

      await onCommentSubmit(makeCommentSubmitEvent(), context);

      expect(reddit.report).toHaveBeenCalledWith(commentAPI, {
        reason: "Bad User Score (0.6: 3 of 5 recent comments removed)",
      });
    });

    it("retries comment filtering once on transient failure and succeeds on second attempt", async () => {
      vi.useFakeTimers();
      const existing: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5"],
        removed_comment_ids: ["t1_1", "t1_2", "t1_3"],
        score: 0.6,
        numComments_for_score: 10,
      };
      const commentAPI = makeMockCommentAPI({
        filter: vi
          .fn()
          .mockRejectedValueOnce(new Error("transient filter error"))
          .mockResolvedValueOnce(undefined),
      });
      const { context } = createMockContext({
        settings: { reportComments: false, filterComments: true, filterThreshold: 0.5, removeComments: false },
        userHashes: { testuser: makeHashFromUserData(existing) },
        commentAPI,
      });

      const promise = onCommentSubmit(makeCommentSubmitEvent(), context);
      await vi.advanceTimersByTimeAsync(1000);
      await promise;

      expect(commentAPI.filter).toHaveBeenCalledTimes(2);
      expect(console.error).toHaveBeenCalledWith(
        "[comment] u/testuser: Error filtering t1_new (attempt 1/2)",
        expect.any(Error)
      );
      expect(console.info).toHaveBeenCalledWith(
        "[comment] u/testuser: Filtered t1_new (score=0.6, comments=6, removed=3)"
      );
    });

    it("retries comment removal once on transient failure and succeeds on second attempt", async () => {
      vi.useFakeTimers();
      const existing: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5"],
        removed_comment_ids: ["t1_1", "t1_2", "t1_3"],
        score: 0.6,
        numComments_for_score: 10,
      };
      const commentAPI = makeMockCommentAPI({
        remove: vi
          .fn()
          .mockRejectedValueOnce(new Error("transient error"))
          .mockResolvedValueOnce(undefined),
      });
      const { context } = createMockContext({
        settings: { reportComments: false, removeComments: true, removeThreshold: 0.6 },
        userHashes: { testuser: makeHashFromUserData(existing) },
        commentAPI,
      });

      const promise = onCommentSubmit(makeCommentSubmitEvent(), context);
      await vi.advanceTimersByTimeAsync(1000);
      await promise;

      expect(commentAPI.remove).toHaveBeenCalledTimes(2);
      expect(console.error).toHaveBeenCalledWith(
        "[comment] u/testuser: Error removing t1_new (attempt 1/2)",
        expect.any(Error)
      );
      expect(console.info).toHaveBeenCalledWith(
        "[comment] u/testuser: Removed t1_new (score=0.6, comments=6, removed=3)"
      );
    });

    it("recalculates score before actioning when numComments setting changed", async () => {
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

      expect(reddit.getCommentById).not.toHaveBeenCalled();
      expect(reddit.report).not.toHaveBeenCalled();
    });

    it("handles persistent report and remove errors gracefully and still tracks the comment", async () => {
      vi.useFakeTimers();
      const existing: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5"],
        removed_comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4"],
        score: 0.8,
        numComments_for_score: 10,
      };

      // Report error path
      const { context: ctxReport, reddit: redditReport, redis: redisReport } = createMockContext({
        settings: { reportComments: true, reportThreshold: 0.4, removeComments: false },
        userHashes: { testuser: makeHashFromUserData(existing) },
      });
      redditReport.report.mockRejectedValue(new Error("report failed"));
      await expect(onCommentSubmit(makeCommentSubmitEvent(), ctxReport)).resolves.toBeUndefined();
      expect(console.error).toHaveBeenCalledWith(
        "[comment] u/testuser: Error reporting t1_new",
        expect.any(Error)
      );
      expect(redisReport.hSet).toHaveBeenCalled();

      // Persistent remove error path
      const commentAPI = makeMockCommentAPI({
        remove: vi.fn().mockRejectedValue(new Error("remove failed")),
      });
      const { context: ctxRemove, redis: redisRemove } = createMockContext({
        settings: {
          reportComments: false,
          removeComments: true,
          removeThreshold: 0.6,
        },
        userHashes: { testuser: makeHashFromUserData(existing) },
        commentAPI,
      });

      const promise = onCommentSubmit(makeCommentSubmitEvent(), ctxRemove);
      await vi.advanceTimersByTimeAsync(1000);
      await expect(promise).resolves.toBeUndefined();

      expect(console.error).toHaveBeenCalledWith(
        "[comment] u/testuser: Error removing t1_new (attempt 1/2)",
        expect.any(Error)
      );
      expect(console.error).toHaveBeenCalledWith(
        "[comment] u/testuser: Error removing t1_new (attempt 2/2)",
        expect.any(Error)
      );
      expect(commentAPI.addRemovalNote).not.toHaveBeenCalled();
      expect(redisRemove.hSet).toHaveBeenCalled();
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
    it("warns and skips when action, targetComment, targetUser, or moderator is missing", async () => {
      const { context, redis } = createMockContext();

      await onModAction(makeModActionEvent({ action: undefined }), context);
      expect(console.warn).toHaveBeenCalledWith(
        "[modaction] Missing action in ModAction event; skipping"
      );

      await onModAction(makeModActionEvent({ targetComment: undefined }), context);
      expect(console.warn).toHaveBeenCalledWith(
        "[modaction] Missing targetComment in removecomment ModAction event; skipping"
      );

      await onModAction(makeModActionEvent({ targetUser: undefined }), context);
      expect(console.warn).toHaveBeenCalledWith(
        "[modaction] Missing targetUser in removecomment ModAction event on t1_1; skipping"
      );

      await onModAction(makeModActionEvent({ moderator: undefined }), context);
      expect(console.warn).toHaveBeenCalledWith(
        "[modaction] Missing moderator in removecomment ModAction event on t1_1; skipping"
      );

      expect(redis.hGetAll).not.toHaveBeenCalled();
    });

    it("ignores non-comment removal/approval mod actions", async () => {
      const { context, redis } = createMockContext();

      await onModAction(makeModActionEvent({ action: "removelink" }), context);
      await onModAction(makeModActionEvent({ action: "banuser" }), context);

      expect(redis.hGetAll).not.toHaveBeenCalled();
    });

    it("ignores actions targeting AutoModerator, ModTeam, [deleted], or app account", async () => {
      const { context, redis } = createMockContext();

      for (const name of ["AutoModerator", "testsub-ModTeam", "[deleted]", "user-scorer"]) {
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

    it("schedules delayedModAction when removal targets untracked comment with missing createdAt by AutoModerator or reddit", async () => {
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

    it("does not delay approvecomment or old AutoModerator/reddit removals on untracked comments", async () => {
      const { context, scheduler } = createMockContext();

      // Recent approvecomment by AutoModerator should not be delayed
      await onModAction(
        makeModActionEvent({
          action: "approvecomment",
          targetComment: { id: "t1_approve", createdAt: Date.now() - 2000 } as never,
          moderator: { id: "t2_m", name: "AutoModerator" } as never,
        }),
        context
      );

      // Old comment removed by AutoModerator or reddit should not be delayed
      for (const modName of ["AutoModerator", "reddit"]) {
        await onModAction(
          makeModActionEvent({
            action: "removecomment",
            targetComment: { id: "t1_old", createdAt: Date.now() - 120_000 } as never,
            moderator: { id: "t2_m", name: modName } as never,
          }),
          context
        );
      }

      expect(scheduler.runJob).not.toHaveBeenCalled();
    });

    it("schedules delayedModAction for any moderator when untracked comment was created recently (seconds or ms)", async () => {
      const { context, scheduler } = createMockContext();

      // createdAt in seconds (5s ago)
      await onModAction(
        makeModActionEvent({
          targetComment: { id: "t1_recent_sec", createdAt: Math.floor(Date.now() / 1000) - 5 } as never,
          moderator: { id: "t2_m", name: "other-mod-bot" } as never,
        }),
        context
      );

      // createdAt in milliseconds (5s ago)
      await onModAction(
        makeModActionEvent({
          targetComment: { id: "t1_recent_ms", createdAt: Date.now() - 5000 } as never,
          moderator: { id: "t2_m", name: "human_mod" } as never,
        }),
        context
      );

      // createdAt slightly ahead of local clock due to skew (500ms in the future)
      await onModAction(
        makeModActionEvent({
          targetComment: { id: "t1_clock_skew", createdAt: Date.now() + 500 } as never,
          moderator: { id: "t2_m", name: "human_mod" } as never,
        }),
        context
      );

      expect(scheduler.runJob).toHaveBeenCalledTimes(3);
    });

    it("logs debug skip without scheduling when untracked comment is old or missing createdAt and mod is human", async () => {
      const { context, scheduler } = createMockContext();

      await onModAction(
        makeModActionEvent({
          targetComment: { id: "t1_1", createdAt: Date.now() - 120_000 } as never,
        }),
        context
      );
      await onModAction(
        makeModActionEvent({
          targetComment: { id: "t1_2", createdAt: 0 } as never,
        }),
        context
      );

      expect(scheduler.runJob).not.toHaveBeenCalled();
      expect(console.debug).toHaveBeenCalledWith(
        "[debug] [modaction] u/testuser: Skipped removecomment on t1_1 by u/mod1, user or comment not tracked"
      );
      expect(console.debug).toHaveBeenCalledWith(
        "[debug] [modaction] u/testuser: Skipped removecomment on t1_2 by u/mod1, user or comment not tracked"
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
      const { context, store, redis, settings } = createMockContext({
        settings: { ignoredMods: "AutoModerator" },
        userHashes: { testuser: makeHashFromUserData(existing) },
      });

      await onModAction(
        makeModActionEvent({ action: "removecomment", targetComment: { id: "t1_1" } as never }),
        context
      );
      expect(settings.getAll).toHaveBeenCalledTimes(1);
      expect(JSON.parse(store.testuser.removed_comment_ids)).toEqual(["t1_1"]);
      expect(Number(store.testuser.score)).toBe(0.2);
      expect(console.info).toHaveBeenCalledWith(
        "[modaction] u/testuser: removecomment by u/mod1 on t1_1 (comments=5, removed=1*, score=0.2)"
      );

      await onModAction(
        makeModActionEvent({ action: "spamcomment", targetComment: { id: "t1_2" } as never }),
        context
      );
      expect(JSON.parse(store.testuser.removed_comment_ids)).toEqual(["t1_1", "t1_2"]);
      expect(Number(store.testuser.score)).toBe(0.4);
      expect(redis.zAdd).toHaveBeenLastCalledWith(USERS_KEY, { member: "testuser", score: 0.4 });
    });

    it("logs placeholder score=-1 when removing a comment from an unscored user", async () => {
      const unscored: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2"],
        removed_comment_ids: [],
        score: SCORE_PLACEHOLDER,
        numComments_for_score: 10,
      };
      const { context, store } = createMockContext({
        userHashes: { testuser: makeHashFromUserData(unscored) },
      });

      await onModAction(
        makeModActionEvent({ action: "removecomment", targetComment: { id: "t1_1" } as never }),
        context
      );

      expect(JSON.parse(store.testuser.removed_comment_ids)).toEqual(["t1_1"]);
      expect(console.info).toHaveBeenCalledWith(
        "[modaction] u/testuser: removecomment by u/mod1 on t1_1 (comments=2, removed=1, score=-1)"
      );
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

      await onModAction(
        makeModActionEvent({ action: "removecomment", targetComment: { id: "t1_1" } as never }),
        context
      );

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

      await onModAction(
        makeModActionEvent({ action: "approvecomment", targetComment: { id: "t1_1" } as never }),
        context
      );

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

      await onModAction(
        makeModActionEvent({ action: "approvecomment", targetComment: { id: "t1_1" } as never }),
        context
      );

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

    it("skips delayed removal if the comment was subsequently approved", async () => {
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
        commentAPI: makeMockCommentAPI({ id: "t1_5", approved: true }),
      });

      await onDelayedModAction(
        {
          name: "delayedModAction",
          data: { action: "removecomment", username: "testuser", comment_id: "t1_5", moderator: "AutoModerator" },
        },
        context
      );

      expect(redis.hSet).not.toHaveBeenCalled();
      expect(console.debug).toHaveBeenCalledWith(
        "[debug] [scheduler] u/testuser: Skipped delayed removecomment by u/AutoModerator on t1_5, comment is now approved"
      );
    });

    it("proceeds with delayed mod action if verifying live comment state fails", async () => {
      const existing: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5"],
        removed_comment_ids: [],
        score: 0,
        numComments_for_score: 10,
      };
      const { context, reddit, store } = createMockContext({
        userHashes: { testuser: makeHashFromUserData(existing) },
      });
      reddit.getCommentById.mockRejectedValue(new Error("reddit timeout"));

      await onDelayedModAction(
        {
          name: "delayedModAction",
          data: { action: "spamcomment", username: "testuser", comment_id: "t1_5", moderator: "AutoModerator" },
        },
        context
      );

      expect(console.warn).toHaveBeenCalledWith(
        "[scheduler] u/testuser: Unable to verify current status of t1_5 during delayed spamcomment; proceeding",
        expect.any(Error)
      );
      expect(JSON.parse(store.testuser.removed_comment_ids)).toEqual(["t1_5"]);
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

    it("shows unavailable toast when comment author is deleted and handles missing currentUsername", async () => {
      const { context, ui, redis } = createMockContext({
        currentUsername: undefined,
        commentAPI: makeMockCommentAPI({ authorName: "[deleted]" }),
      });

      await showUserScore({ targetId: "t1_del" } as MenuItemOnPressEvent, context);

      expect(redis.hGetAll).not.toHaveBeenCalled();
      expect(ui.showToast).toHaveBeenCalledWith({
        appearance: "neutral",
        text: "User Score unavailable (comment author is deleted)",
      });
      expect(console.info).toHaveBeenCalledWith(
        "[app] u/unknown requested score on t1_del (Author deleted)"
      );
    });

    it("shows not-tracked toast for ignored system accounts", async () => {
      const { context, ui, redis } = createMockContext({
        commentAPI: makeMockCommentAPI({ authorName: "AutoModerator" }),
      });

      await showUserScore({ targetId: "t1_am" } as MenuItemOnPressEvent, context);

      expect(redis.hGetAll).not.toHaveBeenCalled();
      expect(ui.showToast).toHaveBeenCalledWith({
        appearance: "neutral",
        text: "User Score not tracked for u/AutoModerator",
      });
    });

    it("shows error toast when retrieving comment or user data fails", async () => {
      const { context, reddit, ui } = createMockContext();
      reddit.getCommentById.mockRejectedValue(new Error("reddit failure"));

      await showUserScore({ targetId: "t1_err" } as MenuItemOnPressEvent, context);

      expect(console.error).toHaveBeenCalledWith(
        "[app] Error retrieving User Score for t1_err",
        expect.any(Error)
      );
      expect(ui.showToast).toHaveBeenCalledWith({
        appearance: "neutral",
        text: "Error retrieving User Score!",
      });
    });

    it("shows unassigned toast when user has no tracked comments", async () => {
      const { context, ui } = createMockContext();

      await showUserScore({ targetId: "t1_abc" } as MenuItemOnPressEvent, context);

      expect(ui.showToast).toHaveBeenCalledWith({
        appearance: "neutral",
        text: "u/testuser: User Score not yet assigned (no tracked comments)",
      });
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
      expect(ui1.showToast).toHaveBeenCalledWith({
        appearance: "neutral",
        text: "u/testuser: User Score not yet assigned (only 1 tracked comment)",
      });

      const threeComments: UserData = {
        ...oneComment,
        comment_ids: ["t1_1", "t1_2", "t1_3"],
      };
      const { context: ctx3, ui: ui3 } = createMockContext({
        userHashes: { testuser: makeHashFromUserData(threeComments) },
      });

      await showUserScore({ targetId: "t1_1" } as MenuItemOnPressEvent, ctx3);
      expect(ui3.showToast).toHaveBeenCalledWith({
        appearance: "neutral",
        text: "u/testuser: User Score not yet assigned (only 3 tracked comments)",
      });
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
      expect(uiPlain.showToast).toHaveBeenCalledWith({
        appearance: "neutral",
        text: "u/testuser: User Score 0.4 (2 of 5 recent comments removed)",
      });

      const { context: ctxIgnored, ui: uiIgnored } = createMockContext({
        settings: { ignoredMods: "AutoModerator" },
        userHashes: { testuser: makeHashFromUserData(existing) },
      });
      await showUserScore({ targetId: "t1_1" } as MenuItemOnPressEvent, ctxIgnored);
      expect(uiIgnored.showToast).toHaveBeenCalledWith({
        appearance: "neutral",
        text: "u/testuser: User Score 0.4 (2* of 5 recent comments removed; some mods ignored)",
      });
    });

    it("recalculates and persists both score and numComments_for_score when numComments setting changed", async () => {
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

      expect(redis.hSet).toHaveBeenCalledWith("testuser", {
        score: "0.2",
        numComments_for_score: "5",
      });
      expect(redis.zAdd).toHaveBeenCalledWith(USERS_KEY, { member: "testuser", score: 0.2 });
      expect(ui.showToast).toHaveBeenCalledWith({
        appearance: "neutral",
        text: "u/testuser: User Score 0.2 (1 of 5 recent comments removed)",
      });
    });

    it("self-heals negative placeholder score when user already has sufficient history", async () => {
      const corrupted: UserData = {
        id: "t2_user1",
        name: "testuser",
        comment_ids: ["t1_1", "t1_2", "t1_3", "t1_4", "t1_5"],
        removed_comment_ids: ["t1_1", "t1_2"],
        score: SCORE_PLACEHOLDER,
        numComments_for_score: 10,
      };
      const { context, redis, ui } = createMockContext({
        settings: { numComments: 10 },
        userHashes: { testuser: makeHashFromUserData(corrupted) },
      });

      await showUserScore({ targetId: "t1_5" } as MenuItemOnPressEvent, context);

      expect(redis.hSet).toHaveBeenCalledWith("testuser", {
        score: "0.4",
        numComments_for_score: "10",
      });
      expect(ui.showToast).toHaveBeenCalledWith({
        appearance: "neutral",
        text: "u/testuser: User Score 0.4 (2 of 5 recent comments removed)",
      });
    });
  });

  describe("generateReport", () => {
    it("shows toast and does not send modmail when there are no tracked users", async () => {
      const { context, reddit, ui } = createMockContext({ currentUsername: undefined });

      await generateReport({} as MenuItemOnPressEvent, context);

      expect(ui.showToast).toHaveBeenCalledWith({
        appearance: "neutral",
        text: "No tracked users!",
      });
      expect(reddit.modMail.createModInboxConversation).not.toHaveBeenCalled();
    });

    it("sends formatted modmail report with 1:1 histogram bars and settings summary", async () => {
      const { context, reddit, ui } = createMockContext({
        settings: {
          numComments: 10,
          reportComments: true,
          reportThreshold: 0.4,
          filterComments: true,
          filterThreshold: 0.5,
          removeComments: true,
          removeThreshold: 0.8,
          ignoredMods: "AutoModerator",
        },
        sortedUsers: [
          { member: "u0", score: -1 },
          { member: "u1", score: 0 },
          { member: "u2", score: 0.2 },
          { member: "u3", score: 0.5 },
          { member: "u4", score: 1 },
        ],
      });

      await generateReport({} as MenuItemOnPressEvent, context);

      expect(reddit.modMail.createModInboxConversation).toHaveBeenCalledTimes(1);
      const args = reddit.modMail.createModInboxConversation.mock.calls[0][0];
      expect(args.subredditId).toBe("t5_sub1");
      expect(args.subject).toBe("User Scorer Report");
      expect(args.bodyMarkdown).toContain("* Tracked Users: 5\n");
      expect(args.bodyMarkdown).toContain("* Unscored Users: 1 (20.0%)\n");
      expect(args.bodyMarkdown).toContain("* Scored Users: 4 (80.0%)\n");
      expect(args.bodyMarkdown).toContain("  * Zero Score (0.0): 1 (25.0% of scored)\n");
      expect(args.bodyMarkdown).toContain("  * Nonzero Score (> 0.0): 3 (75.0% of scored)\n");
      expect(args.bodyMarkdown).toContain("x = 0.0 | -- Not Shown -- (1)");
      expect(args.bodyMarkdown).toContain("0.1 < x ≤ 0.2 |█ (1)");
      expect(args.bodyMarkdown).toContain("x = 1.0 |█ (1)");
      expect(args.bodyMarkdown).toContain("* Mean Score (excluding 0.0): 0.567\n");
      expect(args.bodyMarkdown).toContain("* Median Score (excluding 0.0): 0.5\n\n**Settings**");
      expect(args.bodyMarkdown).toContain("* Comment Reporting: Enabled (0.4 threshold)");
      expect(args.bodyMarkdown).toContain("* Comment Filtering: Enabled (0.5 threshold)");
      expect(args.bodyMarkdown).toContain("* Comment Removal: Enabled (0.8 threshold)");
      expect(args.bodyMarkdown).toContain("* Ignored Moderators: AutoModerator");
      expect(args.bodyMarkdown).toContain("https://developers.reddit.com/r/testsub/apps/user-scorer");
      expect(args.bodyMarkdown).toContain("Report requested by u/mod1.");
      expect(ui.showToast).toHaveBeenCalledWith({
        appearance: "success",
        text: "Check Modmail for the report!",
      });
    });

    it("scales histogram bars proportionally with sliver for tiny nonzero bins and flags incomplete data", async () => {
      const manyOnes = Array.from({ length: HISTOGRAM_MAX_BAR_LENGTH * 4 }, (_, i) => ({
        member: `one_${i}`,
        score: 1,
      }));
      const halfBucket = Array.from({ length: HISTOGRAM_MAX_BAR_LENGTH * 2 }, (_, i) => ({
        member: `mid_${i}`,
        score: 0.5,
      }));
      const tinyTail = [{ member: "tail_0", score: 0.95 }]; // 1/120 * 30 = 0.25 -> rounds to 0 -> "▏"
      const all = [...halfBucket, ...tinyTail, ...manyOnes];
      const { context, reddit } = createMockContext({
        settings: {
          reportComments: false,
          removeComments: false,
          ignoredMods: "",
        },
        sortedUsers: all,
        zCardOverride: all.length + 10, // Mismatch -> incomplete
      });

      await generateReport({} as MenuItemOnPressEvent, context);

      const body = reddit.modMail.createModInboxConversation.mock.calls[0][0].bodyMarkdown as string;
      expect(body).toContain("(**Warning! Failed to process all users**)");
      expect(body).toContain(`x = 1.0 |${"█".repeat(HISTOGRAM_MAX_BAR_LENGTH)} (${manyOnes.length})`);
      expect(body).toContain(
        `0.4 < x ≤ 0.5 |${"█".repeat(HISTOGRAM_MAX_BAR_LENGTH / 2)} (${halfBucket.length})`
      );
      expect(body).toContain("0.9 < x < 1.0 |▏ (1)");
      expect(body).toContain("0.0 < x ≤ 0.1 | (0)");
      expect(body).toContain("* Comment Reporting: Disabled");
      expect(body).toContain("* Comment Filtering: Disabled");
      expect(body).toContain("* Comment Removal: Disabled");
      expect(body).toContain("* Ignored Moderators: None");
    });

    it("renders appropriate empty-chart messages when users are unscored or all scored users have 0.0", async () => {
      const { context: ctxUnscored, reddit: redditUnscored } = createMockContext({
        sortedUsers: [{ member: "u0", score: -1 }],
      });
      await generateReport({} as MenuItemOnPressEvent, ctxUnscored);
      const bodyUnscored = redditUnscored.modMail.createModInboxConversation.mock.calls[0][0]
        .bodyMarkdown as string;
      expect(bodyUnscored).toContain("* Unscored Users: 1 (100.0%)\n");
      expect(bodyUnscored).toContain("* Scored Users: 0 (0.0%)\n");
      expect(bodyUnscored).not.toContain("Zero Score (0.0)");
      expect(bodyUnscored).toContain("    No scored users\n\n**Settings**");
      expect(bodyUnscored).not.toContain("* Mean Score");

      const { context: ctxZero, reddit: redditZero } = createMockContext({
        sortedUsers: [
          { member: "u0", score: -1 },
          { member: "u1", score: 0 },
        ],
      });
      await generateReport({} as MenuItemOnPressEvent, ctxZero);
      const bodyZero = redditZero.modMail.createModInboxConversation.mock.calls[0][0]
        .bodyMarkdown as string;
      expect(bodyZero).toContain("  * Zero Score (0.0): 1 (100.0% of scored)\n");
      expect(bodyZero).toContain("  * Nonzero Score (> 0.0): 0 (0.0% of scored)\n");
      expect(bodyZero).toContain("    All scored users have a 0.0 score\n\n**Settings**");
      expect(bodyZero).not.toContain("* Mean Score");
    });

    it("shows error toast when sending report modmail or loading histogram fails", async () => {
      const { context, reddit, ui } = createMockContext({
        sortedUsers: [{ member: "u1", score: 1 }],
      });
      reddit.modMail.createModInboxConversation.mockRejectedValue(new Error("modmail failed"));

      await generateReport({} as MenuItemOnPressEvent, context);

      expect(console.error).toHaveBeenCalledWith(
        "[report] Error generating report",
        expect.any(Error)
      );
      expect(ui.showToast).toHaveBeenCalledWith({
        appearance: "neutral",
        text: "Error generating report!",
      });

      const { context: ctxRedisErr, redis, ui: uiRedisErr } = createMockContext();
      redis.zCard.mockRejectedValue(new Error("redis down"));

      await generateReport({} as MenuItemOnPressEvent, ctxRedisErr);

      expect(uiRedisErr.showToast).toHaveBeenCalledWith({
        appearance: "neutral",
        text: "Error generating report!",
      });
    });
  });
});
