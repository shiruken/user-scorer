import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger, logger } from "./logger.js";

describe("logger", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("prefixes debug, info, warn, and error messages with the domain", () => {
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const log = createLogger("comment");
    const err = new Error("boom");

    log.debug("debug msg", 1);
    log.info("info msg", "extra");
    log.warn("warn msg");
    log.error("error msg", err);

    expect(debugSpy).toHaveBeenCalledWith("[debug] [comment] debug msg", 1);
    expect(logSpy).toHaveBeenCalledWith("[comment] info msg", "extra");
    expect(warnSpy).toHaveBeenCalledWith("[comment] warn msg");
    expect(errorSpy).toHaveBeenCalledWith("[comment] error msg", err);
  });

  it("exposes pre-configured domain loggers", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    logger.comment.info("a");
    logger.modaction.info("b");
    logger.scheduler.info("c");
    logger.report.info("d");
    logger.storage.info("e");
    logger.app.info("f");

    expect(logSpy).toHaveBeenNthCalledWith(1, "[comment] a");
    expect(logSpy).toHaveBeenNthCalledWith(2, "[modaction] b");
    expect(logSpy).toHaveBeenNthCalledWith(3, "[scheduler] c");
    expect(logSpy).toHaveBeenNthCalledWith(4, "[report] d");
    expect(logSpy).toHaveBeenNthCalledWith(5, "[storage] e");
    expect(logSpy).toHaveBeenNthCalledWith(6, "[app] f");
  });
});
