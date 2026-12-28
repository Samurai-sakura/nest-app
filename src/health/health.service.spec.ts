import { Logger } from "@nestjs/common";

jest.mock("@nestjs/config", () => ({ ConfigService: class {} }));
jest.mock("@nestjs/typeorm", () => ({ InjectDataSource: () => () => undefined }));
jest.mock("../access-control/rbac/services/rbac-policy.service", () => ({ RbacPolicyService: class {} }));
jest.mock("../access-control/authorization/services/route-configuration.service", () => ({
  RouteConfigurationService: class {},
}));
jest.mock("../users/services/deletion-eraser-registry.service", () => ({
  DeletionEraserRegistry: class {},
}));
jest.mock("../transformations/services/transformations-readiness.service", () => ({
  TransformationsReadinessService: class {},
}));
jest.mock("../transformations/services/transformations-eraser.service", () => ({
  TRANSFORMATIONS_ERASER: "transformations",
}));
jest.mock("../users/services/profile-photo-eraser.service", () => ({
  PROFILE_PHOTO_ERASER: "profile_photo",
}));

import { HealthService } from "./health.service";

describe("HealthService", () => {
  let env: Record<string, string | undefined>;
  let dataSource: { query: jest.Mock };
  let rbac: { checkReady: jest.Mock };
  let routes: { ready: boolean };
  let erasers: Set<string>;
  let transformations: { checkReady: jest.Mock };
  let service: HealthService;
  let warn: jest.SpyInstance;

  beforeAll(() => {
    warn = jest.spyOn(Logger.prototype, "warn").mockImplementation();
    jest.spyOn(Logger.prototype, "error").mockImplementation();
  });

  afterAll(() => jest.restoreAllMocks());

  beforeEach(() => {
    env = {
      JWT_ACCESS_SECRET: "access",
      JWT_REFRESH_SECRET: "refresh",
      DELETION_CHALLENGE_HMAC_KEY: "k".repeat(32),
      USER_LIST_CURSOR_HMAC_KEYS: `k1:${"c".repeat(32)},k0:${"o".repeat(32)}`,
      USER_LIST_CURSOR_ACTIVE_KEY_ID: "k1",
    };
    erasers = new Set(["profile_photo", "transformations"]);
    dataSource = { query: jest.fn().mockResolvedValue([{ "?column?": 1 }]) };
    rbac = { checkReady: jest.fn().mockResolvedValue(true) };
    routes = { ready: true };
    transformations = { checkReady: jest.fn().mockResolvedValue(true) };
    service = new HealthService(
      dataSource as any,
      rbac as any,
      routes as any,
      { get: (key: string) => env[key] } as any,
      { has: (name: string) => erasers.has(name) } as any,
      transformations as any,
    );
    warn.mockClear();
  });

  it("passes when every check passes", async () => {
    await expect(service.failedChecks()).resolves.toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("reports every failed check and logs them", async () => {
    dataSource.query.mockRejectedValue(new Error("connection refused"));
    rbac.checkReady.mockResolvedValue(false);
    routes.ready = false;
    env.JWT_REFRESH_SECRET = "";
    env.DELETION_CHALLENGE_HMAC_KEY = "";
    env.USER_LIST_CURSOR_ACTIVE_KEY_ID = undefined;
    transformations.checkReady.mockResolvedValue(false);

    await expect(service.failedChecks()).resolves.toEqual([
      "database",
      "rbac_snapshot",
      "route_configuration",
      "jwt_keys",
      "user_deletion",
      "user_list_cursor",
      "transformations",
    ]);
    expect(warn).toHaveBeenCalledWith(
      "Readiness failed checks=database,rbac_snapshot,route_configuration,jwt_keys,user_deletion,user_list_cursor,transformations",
    );
  });

  it.each([
    ["missing", undefined],
    ["shorter than 32 bytes", "k".repeat(31)],
  ])("fails user_deletion when the deletion key is %s", async (_case, key) => {
    env.DELETION_CHALLENGE_HMAC_KEY = key;

    await expect(service.failedChecks()).resolves.toEqual(["user_deletion"]);
  });

  it.each(["profile_photo", "transformations"])(
    "fails user_deletion when the %s eraser is not registered",
    async (name) => {
      erasers.delete(name);

      await expect(service.failedChecks()).resolves.toEqual(["user_deletion"]);
    },
  );

  it.each<[string, Record<string, string | undefined>, string]>([
    ["keys are missing", { USER_LIST_CURSOR_HMAC_KEYS: undefined }, "missing"],
    ["the active kid is unknown", { USER_LIST_CURSOR_ACTIVE_KEY_ID: "k9" }, "unknown_active_kid"],
    [
      "a kid repeats",
      { USER_LIST_CURSOR_HMAC_KEYS: `k1:${"c".repeat(32)},k1:${"o".repeat(32)}` },
      "duplicate_kid",
    ],
    [
      "a key is shorter than 32 bytes",
      { USER_LIST_CURSOR_HMAC_KEYS: `k1:${"c".repeat(32)},k0:short` },
      "short_key",
    ],
  ])("fails user_list_cursor when %s and logs only the reason", async (_case, change, reason) => {
    Object.assign(env, change);

    await expect(service.failedChecks()).resolves.toEqual(["user_list_cursor"]);
    const messages = warn.mock.calls.map(([message]) => String(message));
    expect(messages).toContain(`Readiness user_list_cursor failed reason=${reason}`);
    expect(messages.join("\n")).not.toContain("c".repeat(32));
  });

  it("fails transformations when the module is not ready", async () => {
    transformations.checkReady.mockResolvedValue(false);

    await expect(service.failedChecks()).resolves.toEqual(["transformations"]);
  });
});
