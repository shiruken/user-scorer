import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger, logger } from "./logger.js";

describe("logger", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("prefixes debug, info, warn, and error messages with the domain", () => {
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const log = createLogger("comment");
    const err = new Error("boom");

    log.debug("debug msg", 1);
    log.info("info msg", "extra");
    log.warn("warn msg");
    log.error("error msg", err);

    expect(debugSpy).toHaveBeenCalledWith("[debug] [comment] debug msg", 1);
    expect(infoSpy).toHaveBeenCalledWith("[comment] info msg", "extra");
    expect(warnSpy).toHaveBeenCalledWith("[comment] warn msg");
    expect(errorSpy).toHaveBeenCalledWith("[comment] error msg", err);
  });

  it("exposes pre-configured domain loggers", () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

    logger.comment.info("a");
    logger.modaction.info("b");
    logger.scheduler.info("c");
    logger.report.info("d");
    logger.storage.info("e");
    logger.app.info("f");

    expect(infoSpy).toHaveBeenNthCalledWith(1, "[comment] a");
    expect(infoSpy).toHaveBeenNthCalledWith(2, "[modaction] b");
    expect(infoSpy).toHaveBeenNthCalledWith(3, "[scheduler] c");
    expect(infoSpy).toHaveBeenNthCalledWith(4, "[report] d");
    expect(infoSpy).toHaveBeenNthCalledWith(5, "[storage] e");
    expect(infoSpy).toHaveBeenNthCalledWith(6, "[app] f");
  });
});
