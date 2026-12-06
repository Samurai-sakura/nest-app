import { HttpException, Logger } from "@nestjs/common";
import {
  DELETION_SEND_LIMIT,
  DELETION_SEND_WINDOW_MS,
  DeletionSendLimiter,
} from "./deletion-send-limiter.service";

describe("DeletionSendLimiter", () => {
  let now: number;
  let limiter: DeletionSendLimiter;
  let warn: jest.SpyInstance;

  afterEach(() => jest.restoreAllMocks());

  beforeEach(() => {
    now = 1_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    warn = jest.spyOn(Logger.prototype, "warn").mockImplementation();
    limiter = new DeletionSendLimiter();
  });

  const recordTimes = (count: number, user = "user-1") => {
    for (let i = 0; i < count; i++) {
      limiter.check(user);
      limiter.record(user);
    }
  };

  function rejection(user = "user-1") {
    try {
      limiter.check(user);
    } catch (error) {
      return error as HttpException;
    }
    return null;
  }

  it("allows exactly 5 emails per hour", () => {
    recordTimes(DELETION_SEND_LIMIT);

    const error = rejection();

    expect(error!.getStatus()).toBe(429);
    expect(error!.getResponse()).toEqual({
      statusCode: 429,
      code: "rate_limited",
      message: "Too many deletion confirmation emails, retry in 3600 seconds",
      retryAfterSeconds: 3600,
    });
  });

  it("does not spend the limit on a check without a record", () => {
    for (let i = 0; i < DELETION_SEND_LIMIT * 2; i++) {
      limiter.check("user-1");
    }

    expect(rejection()).toBeNull();
  });

  it("counts every user separately", () => {
    recordTimes(DELETION_SEND_LIMIT);

    expect(rejection("user-2")).toBeNull();
  });

  it("frees a slot when the oldest email leaves the window", () => {
    recordTimes(1);
    now += 10_000;
    recordTimes(DELETION_SEND_LIMIT - 1);

    now += DELETION_SEND_WINDOW_MS - 10_000;
    expect(rejection()).toBeNull();
  });

  it("reports the time until the oldest email leaves the window", () => {
    recordTimes(DELETION_SEND_LIMIT);
    now += 1_000_000;

    expect(rejection()!.getResponse()).toMatchObject({ retryAfterSeconds: 2600 });
  });

  it("logs the rejection without the user id", () => {
    recordTimes(DELETION_SEND_LIMIT);

    rejection();

    expect(warn).toHaveBeenCalledWith(
      "Deletion challenge rejected reason=rate_limited retryAfterSeconds=3600",
    );
    expect(String(warn.mock.calls[0][0])).not.toContain("user-1");
  });
});
