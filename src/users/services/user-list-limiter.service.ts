import { HttpException, HttpStatus, Injectable } from "@nestjs/common";

export const USER_LIST_ACTOR_LIMIT = 60;
export const USER_LIST_WINDOW_MS = 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 1000;

@Injectable()
export class UserListLimiter {
  private readonly requests = new Map<string, number[]>();
  private lastSweep = Date.now();

  public consume(actorUserId: string) {
    const now = Date.now();
    const recent = this.recent(actorUserId, now);

    if (recent.length >= USER_LIST_ACTOR_LIMIT) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((recent[0] + USER_LIST_WINDOW_MS - now) / 1000),
      );
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          code: "rate_limited",
          message: `Too many user list requests, retry in ${retryAfterSeconds} seconds`,
          retryAfterSeconds,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    recent.push(now);
    this.requests.set(actorUserId, recent);
  }

  private recent(key: string, now: number) {
    this.sweep(now);
    const since = now - USER_LIST_WINDOW_MS;
    return (this.requests.get(key) ?? []).filter((at) => at > since);
  }

  private sweep(now: number) {
    if (now - this.lastSweep < SWEEP_INTERVAL_MS) {
      return;
    }
    this.lastSweep = now;
    for (const [key, times] of this.requests) {
      if (times.every((at) => at <= now - USER_LIST_WINDOW_MS)) {
        this.requests.delete(key);
      }
    }
  }
}
