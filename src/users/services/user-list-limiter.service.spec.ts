import { HttpException } from "@nestjs/common";
import { UserListLimiter } from "./user-list-limiter.service";

describe("UserListLimiter", () => {
  let limiter: UserListLimiter;

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date("2026-12-10T10:00:00Z") });
    limiter = new UserListLimiter();
  });

  afterEach(() => jest.useRealTimers());

  const consumeMany = (actor: string, count: number) => {
    for (let i = 0; i < count; i++) limiter.consume(actor);
  };

  it("allows 60 requests of an actor per minute and rejects the 61st with 429", () => {
    consumeMany("actor", 60);

    let failure: HttpException | undefined;
    try {
      limiter.consume("actor");
    } catch (error) {
      failure = error as HttpException;
    }

    expect(failure?.getStatus()).toBe(429);
    expect(failure?.getResponse()).toMatchObject({ code: "rate_limited", retryAfterSeconds: 60 });
  });

  it("counts actors separately", () => {
    consumeMany("first", 60);

    expect(() => limiter.consume("second")).not.toThrow();
  });

  it("frees the window after a minute", () => {
    consumeMany("actor", 60);
    jest.advanceTimersByTime(60_001);

    expect(() => limiter.consume("actor")).not.toThrow();
  });

  it("does not count a rejected request", () => {
    consumeMany("actor", 60);
    jest.advanceTimersByTime(30_000);
    expect(() => limiter.consume("actor")).toThrow();
    jest.advanceTimersByTime(30_001);

    expect(() => limiter.consume("actor")).not.toThrow();
  });
});
