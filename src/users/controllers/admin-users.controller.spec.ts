import { HttpException, Logger } from "@nestjs/common";

jest.mock("@nestjs/config", () => ({ ConfigService: class {} }));
jest.mock("@nestjs/typeorm", () => ({
  InjectRepository: () => () => undefined,
  InjectDataSource: () => () => undefined,
}));
jest.mock("../services/user-list.service", () => ({ UserListService: class {} }));

import { AdminUsersController } from "./admin-users.controller";
import { UserListLimiter } from "../services/user-list-limiter.service";
import { invalidCursor } from "../helpers/user-list-cursor";

const ACTOR = "8d0f2c1e-1111-4e6b-9c0a-1d2e3f4a5b6c";

async function errorOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error as HttpException;
  }
  throw new Error("expected a rejection");
}

describe("AdminUsersController", () => {
  let service: { list: jest.Mock };
  let limiter: UserListLimiter;
  let controller: AdminUsersController;
  let log: jest.SpyInstance;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;

  const lines = () =>
    [...log.mock.calls, ...warn.mock.calls, ...error.mock.calls].map(([m]) => String(m));

  beforeAll(() => {
    log = jest.spyOn(Logger.prototype, "log").mockImplementation();
    warn = jest.spyOn(Logger.prototype, "warn").mockImplementation();
    error = jest.spyOn(Logger.prototype, "error").mockImplementation();
  });

  afterAll(() => jest.restoreAllMocks());

  beforeEach(() => {
    jest.clearAllMocks();
    service = {
      list: jest.fn().mockResolvedValue({
        items: [{ id: "x", email: "alice@gmail.com", displayName: "Alice" }],
        nextCursor: "payload.signature",
      }),
    };
    limiter = new UserListLimiter();
    controller = new AdminUsersController(service as any, limiter);
  });

  it("passes the parsed query to the service and returns its page", async () => {
    const page = await controller.listUsers(ACTOR, { limit: "5", status: "active" });

    expect(page.nextCursor).toBe("payload.signature");
    expect(service.list).toHaveBeenCalledWith({
      query: {
        limit: 5,
        searchBy: null,
        q: null,
        status: "active",
        sort: "createdAt",
        order: "desc",
      },
      cursor: null,
    });
  });

  it("logs a success with actor, parameter names, analytics fields and no values", async () => {
    await controller.listUsers(ACTOR, {
      searchBy: "email",
      q: "alice@",
      status: "active",
      cursor: "secret.cursor",
      limit: "10",
    });

    const [line] = log.mock.calls.map(([m]) => String(m));
    expect(line).toContain("User list result=success");
    expect(line).toContain(`actorUserId=${ACTOR}`);
    expect(line).toContain("params=cursor,limit,q,searchBy,status");
    expect(line).toContain("searchBy=email status=present sort=createdAt order=desc limit=10");
    expect(line).toContain("items=1 hasNext=true");
    expect(line).toMatch(/durationMs=\d+/);
    for (const value of ["alice", "secret.cursor", "payload.signature", "Alice"]) {
      expect(line).not.toContain(value);
    }
  });

  it("logs a rejected query by its safe category and rethrows it", async () => {
    const failure = await errorOf(controller.listUsers(ACTOR, { sort: "password_hash", q: "bob@" }));

    expect(failure.getStatus()).toBe(400);
    expect(service.list).not.toHaveBeenCalled();
    const [line] = warn.mock.calls.map(([m]) => String(m));
    expect(line).toContain("User list result=validation_failed status=400");
    expect(line).not.toContain("bob");
    expect(line).not.toContain("password_hash");
  });

  it("logs invalid_cursor without the cursor", async () => {
    service.list.mockRejectedValueOnce(invalidCursor());

    await errorOf(controller.listUsers(ACTOR, { cursor: "tampered.cursor" }));

    expect(lines().join("\n")).toContain("result=invalid_cursor status=400");
    expect(lines().join("\n")).not.toContain("tampered");
  });

  it("logs a 503 as an error", async () => {
    service.list.mockRejectedValueOnce(
      new HttpException({ statusCode: 503, code: "users_unavailable", message: "x" }, 503),
    );

    expect((await errorOf(controller.listUsers(ACTOR, {}))).getStatus()).toBe(503);
    expect(error.mock.calls.map(([m]) => String(m)).join("\n")).toContain(
      "User list result=users_unavailable status=503",
    );
  });

  it("counts invalid requests towards the actor limit and answers 429 before parsing", async () => {
    for (let i = 0; i < 60; i++) {
      await errorOf(controller.listUsers(ACTOR, { limit: "0" }));
    }

    const failure = await errorOf(controller.listUsers(ACTOR, {}));

    expect(failure.getStatus()).toBe(429);
    expect(service.list).not.toHaveBeenCalled();
    expect(warn.mock.calls.at(-1)?.[0]).toContain("result=rate_limited status=429");
  });
});
