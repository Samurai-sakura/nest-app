import { HttpException, Logger } from "@nestjs/common";
import { IsNull, QueryFailedError } from "typeorm";

jest.mock("@nestjs/config", () => ({ ConfigService: class {} }));
jest.mock("@nestjs/typeorm", () => ({
  InjectRepository: () => () => undefined,
  InjectDataSource: () => () => undefined,
}));

import { UsersService } from "./users.service";
import { User } from "../entities/user.entity";
import { LoginChallenge } from "../../identity/authentication/entities/login-challenge.entity";
import { EmailChangeChallenge } from "../entities/email-change-challenge.entity";
import { DeletionChallenge } from "../entities/deletion-challenge.entity";
import { DeletionJob } from "../entities/deletion-job.entity";
import { UserRole } from "../../access-control/rbac/entities/user-role.entity";
import { RegistrationConfirmation } from "../../identity/registration/entities/registration-confirmation.entity";

async function errorOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected promise to reject");
}

describe("UsersService", () => {
  let userRepository: { findOne: jest.Mock };
  let dataSource: { transaction: jest.Mock };
  let service: UsersService;
  let error: jest.SpyInstance;
  let log: jest.SpyInstance;
  let warn: jest.SpyInstance;

  beforeAll(() => {
    error = jest.spyOn(Logger.prototype, "error").mockImplementation();
    warn = jest.spyOn(Logger.prototype, "warn").mockImplementation();
    log = jest.spyOn(Logger.prototype, "log").mockImplementation();
  });

  afterAll(() => jest.restoreAllMocks());

  beforeEach(() => {
    userRepository = { findOne: jest.fn() };
    dataSource = { transaction: jest.fn() };
    service = new UsersService(
      userRepository as any,
      { read: jest.fn() } as any,
      { getOrThrow: () => "http://localhost:3200" } as any,
      dataSource as any,
    );
    error.mockClear();
    log.mockClear();
    warn.mockClear();
  });

  const connectionRefused = () =>
    Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" });

  it.each([
    ["profile", (s: UsersService) => s.findProfile("user-1")],
    ["photo", (s: UsersService) => s.findPhoto("user-1")],
  ])("answers 503 when the database is unavailable for the %s", async (_case, call) => {
    userRepository.findOne.mockRejectedValue(connectionRefused());

    const failure = (await errorOf(call(service))) as HttpException;

    expect(failure.getStatus()).toBe(503);
    expect(failure.getResponse()).toEqual({
      statusCode: 503,
      code: "users_unavailable",
      message: "User data is temporarily unavailable",
    });
    expect(error).toHaveBeenCalledWith("User data unavailable reason=database userId=user-1");
  });

  it("keeps an unexpected error as it is", async () => {
    const bug = new TypeError("unexpected");
    userRepository.findOne.mockRejectedValue(bug);

    expect(await errorOf(service.findProfile("user-1"))).toBe(bug);
  });

  describe("updateUserProfile", () => {
    const createdAt = new Date("2026-01-01T00:00:00Z");
    const updatedAt = new Date("2026-01-02T00:00:00Z");
    let manager: { findOne: jest.Mock; update: jest.Mock; query: jest.Mock };
    let managerExists: boolean;

    const storedUser = (overrides: Partial<User> = {}) =>
      ({
        id: "user-1",
        email: "alice@gmail.com",
        displayName: "Alice",
        photoKey: null,
        status: "active",
        passwordHash: "hash",
        createdAt,
        updatedAt,
        ...overrides,
      }) as User;

    const updatesOf = (entity: unknown) =>
      manager.update.mock.calls.filter(([target]) => target === entity);

    beforeEach(() => {
      managerExists = true;
      manager = {
        findOne: jest.fn().mockResolvedValue(storedUser()),
        update: jest.fn().mockResolvedValue({ affected: 1 }),
        query: jest.fn(async (sql: string) =>
          sql.includes("EXISTS") ? [{ exists: managerExists }] : [],
        ),
      };
      dataSource.transaction.mockImplementation((work) => work(manager));
    });

    it("rejects an empty update before the database", async () => {
      const failure = (await errorOf(service.updateUserProfile("user-1", {}))) as HttpException;

      expect(failure.getStatus()).toBe(400);
      expect(failure.getResponse()).toMatchObject({ code: "empty_update" });
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it("updates only the sent field and returns the safe profile", async () => {
      const profile = await service.updateUserProfile("user-1", { displayName: "Alicia" });

      expect(updatesOf(User)).toEqual([
        [User, { id: "user-1" }, { displayName: "Alicia", updatedAt: expect.any(Date) }],
      ]);
      expect(profile).toEqual({
        id: "user-1",
        email: "alice@gmail.com",
        displayName: "Alicia",
        photoUrl: null,
        status: "active",
        createdAt,
        updatedAt: expect.any(Date),
      });
      expect(profile.updatedAt).not.toEqual(updatedAt);
      expect(profile).not.toHaveProperty("passwordHash");
    });

    it("locks the user row for update", async () => {
      await service.updateUserProfile("user-1", { displayName: "Alicia" });

      expect(manager.findOne).toHaveBeenCalledWith(User, {
        where: { id: "user-1" },
        lock: { mode: "pessimistic_write" },
      });
    });

    it("treats unchanged values as a no-op without touching updatedAt", async () => {
      const profile = await service.updateUserProfile("user-1", {
        displayName: "Alice",
        email: "alice@gmail.com",
        status: "active",
      });

      expect(manager.update).not.toHaveBeenCalled();
      expect(profile.updatedAt).toBe(updatedAt);
    });

    it("clears displayName with null", async () => {
      const profile = await service.updateUserProfile("user-1", { displayName: null });

      expect(updatesOf(User)[0][2]).toMatchObject({ displayName: null });
      expect(profile.displayName).toBeNull();
    });

    it("answers 404 for a missing user", async () => {
      manager.findOne.mockResolvedValue(null);

      const failure = (await errorOf(
        service.updateUserProfile("user-1", { displayName: "A" }),
      )) as HttpException;

      expect(failure.getStatus()).toBe(404);
      expect(failure.getResponse()).toMatchObject({ code: "user_not_found" });
    });

    it.each(["pending", "deleting", "deleted"] as const)(
      "answers 409 for a %s user without changes",
      async (status) => {
        manager.findOne.mockResolvedValue(storedUser({ status }));

        const failure = (await errorOf(
          service.updateUserProfile("user-1", { displayName: "A" }),
        )) as HttpException;

        expect(failure.getStatus()).toBe(409);
        expect(failure.getResponse()).toMatchObject({ code: "user_state_conflict" });
        expect(manager.update).not.toHaveBeenCalled();
      },
    );

    it("lets a blocked user be edited and unblocked", async () => {
      manager.findOne.mockResolvedValue(storedUser({ status: "blocked" }));

      const profile = await service.updateUserProfile("user-1", { status: "active" });

      expect(profile.status).toBe("active");
      expect(updatesOf(LoginChallenge)).toEqual([]);
    });

    it("consumes the email challenge as admin_override on a direct email change", async () => {
      await service.updateUserProfile("user-1", { email: "new@gmail.com" });

      expect(updatesOf(EmailChangeChallenge)).toEqual([
        [
          EmailChangeChallenge,
          { userId: "user-1", consumedAt: IsNull() },
          { consumedAt: expect.any(Date), consumedReason: "admin_override" },
        ],
      ]);
      expect(updatesOf(LoginChallenge)).toEqual([]);
    });

    it("locks the policy and consumes challenges as user_inactive when blocking", async () => {
      const profile = await service.updateUserProfile("user-1", { status: "blocked" });

      expect(manager.query.mock.calls[0][0]).toContain("FOR UPDATE");
      expect(manager.query.mock.invocationCallOrder[0]).toBeLessThan(
        manager.findOne.mock.invocationCallOrder[0],
      );
      for (const entity of [LoginChallenge, EmailChangeChallenge]) {
        expect(updatesOf(entity)).toEqual([
          [
            entity,
            { userId: "user-1", consumedAt: IsNull() },
            { consumedAt: expect.any(Date), consumedReason: "user_inactive" },
          ],
        ]);
      }
      expect(profile.status).toBe("blocked");
    });

    it.each([
      ["active", "blocked"],
      ["blocked", "active"],
    ] as const)("logs the committed transition %s -> %s", async (from, to) => {
      manager.findOne.mockResolvedValue(storedUser({ status: from }));

      await service.updateUserProfile("user-1", { status: to });

      expect(log).toHaveBeenCalledWith(
        `User status changed transition=${from}->${to} userId=user-1`,
      );
    });

    it("does not log a transition for an unchanged status or a rolled back block", async () => {
      await service.updateUserProfile("user-1", { status: "active" });
      managerExists = false;
      await errorOf(service.updateUserProfile("user-1", { status: "blocked" }));

      expect(log).not.toHaveBeenCalled();
    });

    it("does not lock the policy for other changes", async () => {
      await service.updateUserProfile("user-1", { displayName: "Alicia", status: "active" });

      expect(manager.query).not.toHaveBeenCalled();
    });

    it("refuses to block the last active rbac manager", async () => {
      managerExists = false;

      const failure = (await errorOf(
        service.updateUserProfile("user-1", { status: "blocked" }),
      )) as HttpException;

      expect(failure.getStatus()).toBe(409);
      expect(failure.getResponse()).toMatchObject({ code: "last_rbac_manager" });
      expect(updatesOf(LoginChallenge)).toEqual([]);
    });

    it("answers 409 email_taken on the users.email unique violation", async () => {
      manager.update.mockRejectedValueOnce(
        new QueryFailedError(
          "UPDATE",
          [],
          Object.assign(new Error("duplicate key"), {
            code: "23505",
            constraint: "UQ_97672ac88f789774dd47f7c8be3",
          }),
        ),
      );

      const failure = (await errorOf(
        service.updateUserProfile("user-1", { email: "taken@gmail.com" }),
      )) as HttpException;

      expect(failure.getStatus()).toBe(409);
      expect(failure.getResponse()).toEqual({
        statusCode: 409,
        code: "email_taken",
        message: "Email is already in use",
      });
    });

    it("keeps other unique violations as they are", async () => {
      const violation = new QueryFailedError(
        "UPDATE",
        [],
        Object.assign(new Error("duplicate key"), {
          code: "23505",
          constraint: "uq_users_photo_key",
        }),
      );
      manager.update.mockRejectedValueOnce(violation);

      expect(await errorOf(service.updateUserProfile("user-1", { displayName: "A" }))).toBe(
        violation,
      );
    });

    it("answers 503 when the database is unavailable", async () => {
      dataSource.transaction.mockRejectedValue(connectionRefused());

      const failure = (await errorOf(
        service.updateUserProfile("user-1", { displayName: "A" }),
      )) as HttpException;

      expect(failure.getStatus()).toBe(503);
      expect(failure.getResponse()).toMatchObject({ code: "users_unavailable" });
      expect(error).toHaveBeenCalledWith("User data unavailable reason=database userId=user-1");
    });
  });

  describe("deleteUser", () => {
    const jobId = "0123456789abcdef0123456789abcdef";
    const otherJobId = "fedcba9876543210fedcba9876543210";
    const TOMBSTONE = /^deleted\.[0-9a-f]{32}@example\.invalid$/;
    let manager: {
      findOne: jest.Mock;
      insert: jest.Mock;
      update: jest.Mock;
      delete: jest.Mock;
      query: jest.Mock;
    };
    let target: Pick<User, "id" | "status"> | null;
    let keyOwner: Pick<DeletionJob, "id" | "userId"> | null;
    let existingJob: Partial<DeletionJob> | null;
    let managerExists: boolean;

    const updatesOf = (entity: unknown) =>
      manager.update.mock.calls.filter(([entityTarget]) => entityTarget === entity);
    const policyLocks = () =>
      manager.query.mock.calls.filter(([sql]) => sql.includes("FOR UPDATE"));
    const allLogs = () =>
      [...log.mock.calls, ...warn.mock.calls, ...error.mock.calls].map(([message]) => message);

    beforeEach(() => {
      target = { id: "user-1", status: "active" };
      keyOwner = null;
      existingJob = null;
      managerExists = true;
      manager = {
        findOne: jest.fn(async (entity, options) => {
          if (entity === User) return target;
          return "id" in options.where ? keyOwner : existingJob;
        }),
        insert: jest.fn().mockResolvedValue({ identifiers: [{ id: jobId }] }),
        update: jest.fn().mockResolvedValue({ affected: 1 }),
        delete: jest.fn().mockResolvedValue({ affected: 1 }),
        query: jest.fn(async (sql: string) =>
          sql.includes("EXISTS") ? [{ exists: managerExists }] : [],
        ),
      };
      dataSource.transaction.mockImplementation((work) => work(manager));
    });

    it.each(["pending", "active", "blocked"] as const)(
      "accepts a %s user: creates a job, sets deleting and returns 202 body",
      async (status) => {
        target = { id: "user-1", status };

        const result = await service.deleteUser("user-1", jobId);

        expect(result).toEqual({
          jobId,
          status: "queued",
          statusUrl: "/users/user-1/deletion-status",
        });
        expect(manager.insert).toHaveBeenCalledWith(DeletionJob, {
          id: jobId,
          userId: "user-1",
          tombstoneEmail: expect.stringMatching(TOMBSTONE),
        });
        expect(updatesOf(User)).toEqual([
          [User, { id: "user-1" }, { status: "deleting", updatedAt: expect.any(Date) }],
        ]);
        expect(manager.delete).toHaveBeenCalledWith(UserRole, { userId: "user-1" });
        expect(log).toHaveBeenCalledWith("User deletion accepted scope=admin");
      },
    );

    it("consumes every challenge of the target in the same transaction", async () => {
      await service.deleteUser("user-1", jobId);

      for (const entity of [LoginChallenge, EmailChangeChallenge, DeletionChallenge]) {
        expect(updatesOf(entity)).toEqual([
          [
            entity,
            { userId: "user-1", consumedAt: IsNull() },
            { consumedAt: expect.any(Date), consumedReason: "user_inactive" },
          ],
        ]);
      }
      expect(updatesOf(RegistrationConfirmation)).toEqual([
        [
          RegistrationConfirmation,
          { userId: "user-1", consumedAt: IsNull() },
          { consumedAt: expect.any(Date) },
        ],
      ]);
    });

    it("locks the policy before the user and the user row for update", async () => {
      await service.deleteUser("user-1", jobId);

      const userLookup = manager.findOne.mock.calls.findIndex(([entity]) => entity === User);
      expect(policyLocks()).toHaveLength(1);
      expect(manager.query.mock.invocationCallOrder[0]).toBeLessThan(
        manager.findOne.mock.invocationCallOrder[userLookup],
      );
      expect(manager.findOne.mock.calls[userLookup][1]).toMatchObject({
        where: { id: "user-1" },
        lock: { mode: "pessimistic_write" },
      });
    });

    it("checks the rbac manager invariant after removing the target roles", async () => {
      await service.deleteUser("user-1", jobId);

      const invariant = manager.query.mock.calls.findIndex(([sql]) => sql.includes("EXISTS"));
      expect(manager.delete.mock.invocationCallOrder[0]).toBeLessThan(
        manager.query.mock.invocationCallOrder[invariant],
      );
    });

    it("generates a random tombstone for every new job", async () => {
      await service.deleteUser("user-1", jobId);
      await service.deleteUser("user-1", otherJobId);

      const [first, second] = manager.insert.mock.calls.map(([, job]) => job.tombstoneEmail);
      expect(first).toMatch(TOMBSTONE);
      expect(second).toMatch(TOMBSTONE);
      expect(first).not.toBe(second);
    });

    it("answers 409 when the key already belongs to another user", async () => {
      keyOwner = { id: jobId, userId: "user-2" };

      const failure = (await errorOf(service.deleteUser("user-1", jobId))) as HttpException;

      expect(failure.getStatus()).toBe(409);
      expect(failure.getResponse()).toMatchObject({ code: "idempotency_key_conflict" });
      expect(policyLocks()).toEqual([]);
      expect(manager.insert).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        "User deletion rejected reason=idempotency_key_conflict scope=admin",
      );
    });

    it("returns the same job for a repeated key without a second process", async () => {
      keyOwner = { id: jobId, userId: "user-1" };
      target = { id: "user-1", status: "deleting" };
      existingJob = { id: jobId, userId: "user-1", status: "running" };

      const result = await service.deleteUser("user-1", jobId);

      expect(result).toEqual({
        jobId,
        status: "running",
        statusUrl: "/users/user-1/deletion-status",
      });
      expect(manager.insert).not.toHaveBeenCalled();
      expect(manager.update).not.toHaveBeenCalled();
      expect(manager.delete).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith("User deletion repeated scope=admin");
    });

    it("returns the existing job for another key of the same user", async () => {
      target = { id: "user-1", status: "deleted" };
      existingJob = { id: jobId, userId: "user-1", status: "succeeded" };

      const result = await service.deleteUser("user-1", otherJobId);

      expect(result).toMatchObject({ jobId, status: "succeeded" });
      expect(manager.insert).not.toHaveBeenCalled();
    });

    it("requeues a failed job without a new job or tombstone", async () => {
      target = { id: "user-1", status: "deleting" };
      existingJob = { id: jobId, userId: "user-1", status: "failed", attempts: 5 };

      const result = await service.deleteUser("user-1", otherJobId);

      expect(result).toMatchObject({ jobId, status: "queued" });
      expect(updatesOf(DeletionJob)).toEqual([
        [
          DeletionJob,
          jobId,
          {
            status: "queued",
            attempts: 0,
            nextAttemptAt: expect.any(Date),
            leaseUntil: null,
            lastErrorCode: null,
          },
        ],
      ]);
      expect(manager.insert).not.toHaveBeenCalled();
      expect(updatesOf(User)).toEqual([]);
      expect(log).toHaveBeenCalledWith("User deletion requeued scope=admin");
    });

    it("answers 404 for a missing user without creating a job", async () => {
      target = null;

      const failure = (await errorOf(service.deleteUser("user-1", jobId))) as HttpException;

      expect(failure.getStatus()).toBe(404);
      expect(failure.getResponse()).toMatchObject({ code: "user_not_found" });
      expect(manager.insert).not.toHaveBeenCalled();
    });

    it.each(["deleting", "deleted"] as const)(
      "answers 503 and logs the inconsistency for %s without a job",
      async (status) => {
        target = { id: "user-1", status };

        const failure = (await errorOf(service.deleteUser("user-1", jobId))) as HttpException;

        expect(failure.getStatus()).toBe(503);
        expect(failure.getResponse()).toMatchObject({ code: "deletion_inconsistent" });
        expect(manager.insert).not.toHaveBeenCalled();
        expect(error).toHaveBeenCalledWith(
          `User deletion inconsistent reason=job_missing status=${status} scope=admin`,
        );
      },
    );

    it("refuses to delete the last active rbac manager", async () => {
      managerExists = false;

      const failure = (await errorOf(service.deleteUser("user-1", jobId))) as HttpException;

      expect(failure.getStatus()).toBe(409);
      expect(failure.getResponse()).toMatchObject({ code: "last_rbac_manager" });
      expect(updatesOf(LoginChallenge)).toEqual([]);
      expect(log).not.toHaveBeenCalled();
    });

    it.each(["pk_deletion_jobs", "uq_deletion_jobs_user"])(
      "retries a concurrent insert on %s and returns the winner job",
      async (constraint) => {
        manager.insert.mockImplementationOnce(async () => {
          existingJob = { id: jobId, userId: "user-1", status: "queued" };
          target = { id: "user-1", status: "deleting" };
          throw new QueryFailedError(
            "INSERT",
            [],
            Object.assign(new Error("duplicate key"), { code: "23505", constraint }),
          );
        });

        const result = await service.deleteUser("user-1", otherJobId);

        expect(result).toMatchObject({ jobId, status: "queued" });
        expect(dataSource.transaction).toHaveBeenCalledTimes(2);
        expect(log).toHaveBeenCalledWith("User deletion repeated scope=admin");
      },
    );

    it("keeps other unique violations as they are", async () => {
      const violation = new QueryFailedError(
        "INSERT",
        [],
        Object.assign(new Error("duplicate key"), {
          code: "23505",
          constraint: "uq_deletion_jobs_tombstone",
        }),
      );
      manager.insert.mockRejectedValueOnce(violation);

      expect(await errorOf(service.deleteUser("user-1", jobId))).toBe(violation);
      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
    });

    it("answers 503 when the database is unavailable", async () => {
      dataSource.transaction.mockRejectedValue(connectionRefused());

      const failure = (await errorOf(service.deleteUser("user-1", jobId))) as HttpException;

      expect(failure.getStatus()).toBe(503);
      expect(failure.getResponse()).toMatchObject({ code: "users_unavailable" });
      expect(error).toHaveBeenCalledWith("User deletion unavailable reason=database scope=admin");
    });

    it("never logs the job id, user id or tombstone", async () => {
      await service.deleteUser("user-1", jobId);
      keyOwner = { id: jobId, userId: "user-2" };
      await errorOf(service.deleteUser("user-1", jobId));

      const tombstone = manager.insert.mock.calls[0][1].tombstoneEmail;
      for (const message of allLogs()) {
        expect(message).not.toContain(jobId);
        expect(message).not.toContain("user-1");
        expect(message).not.toContain("user-2");
        expect(message).not.toContain(tombstone);
      }
    });
  });

  describe("deletion status", () => {
    const jobId = "0123456789abcdef0123456789abcdef";
    const createdAt = new Date("2026-01-01T00:00:00Z");
    const updatedAt = new Date("2026-01-01T00:05:00Z");
    let findOne: jest.Mock;

    const storedJob = (overrides: Partial<DeletionJob> = {}) =>
      ({
        id: jobId,
        userId: "user-1",
        status: "running",
        attempts: 2,
        tombstoneEmail: "deleted.00112233445566778899aabbccddeeff@example.invalid",
        lastErrorCode: "photo_storage_unavailable",
        leaseUntil: new Date("2026-01-01T00:10:00Z"),
        nextAttemptAt: null,
        createdAt,
        updatedAt,
        finishedAt: null,
        ...overrides,
      }) as DeletionJob;

    beforeEach(() => {
      findOne = jest.fn().mockResolvedValue(storedJob());
      (dataSource as unknown as { manager: object }).manager = { findOne };
    });

    describe("by receipt", () => {
      it("returns only the minimal status of the job", async () => {
        const status = await service.deletionStatusByReceipt("user-1", jobId);

        expect(status).toEqual({
          jobId,
          status: "running",
          createdAt,
          updatedAt,
          finishedAt: null,
        });
        expect(findOne).toHaveBeenCalledWith(DeletionJob, { where: { id: jobId } });
      });

      it("answers the same 404 for an unknown receipt and a receipt of another user", async () => {
        findOne.mockResolvedValueOnce(null);
        const unknown = (await errorOf(
          service.deletionStatusByReceipt("user-1", jobId),
        )) as HttpException;
        findOne.mockResolvedValueOnce(storedJob({ userId: "user-2" }));
        const foreign = (await errorOf(
          service.deletionStatusByReceipt("user-1", jobId),
        )) as HttpException;

        expect(unknown.getStatus()).toBe(404);
        expect(foreign.getResponse()).toEqual(unknown.getResponse());
        expect(unknown.getResponse()).toMatchObject({ code: "deletion_job_not_found" });
      });

      it("answers 503 when the database is unavailable", async () => {
        findOne.mockRejectedValue(connectionRefused());

        const failure = (await errorOf(
          service.deletionStatusByReceipt("user-1", jobId),
        )) as HttpException;

        expect(failure.getStatus()).toBe(503);
        expect(error).toHaveBeenCalledWith(
          "User deletion status unavailable reason=database scope=self",
        );
      });
    });

    describe("for admin", () => {
      it("finds the job by user and returns the minimal status", async () => {
        findOne.mockResolvedValue(storedJob({ status: "succeeded", finishedAt: updatedAt }));

        const status = await service.deletionStatusForUser("user-1");

        expect(status).toEqual({
          jobId,
          status: "succeeded",
          createdAt,
          updatedAt,
          finishedAt: updatedAt,
        });
        expect(findOne).toHaveBeenCalledWith(DeletionJob, { where: { userId: "user-1" } });
      });

      it("answers 404 when the user has no job", async () => {
        findOne.mockResolvedValue(null);

        const failure = (await errorOf(service.deletionStatusForUser("user-1"))) as HttpException;

        expect(failure.getStatus()).toBe(404);
        expect(failure.getResponse()).toMatchObject({ code: "deletion_job_not_found" });
      });

      it("answers 503 when the database is unavailable", async () => {
        findOne.mockRejectedValue(connectionRefused());

        const failure = (await errorOf(service.deletionStatusForUser("user-1"))) as HttpException;

        expect(failure.getStatus()).toBe(503);
        expect(error).toHaveBeenCalledWith(
          "User deletion status unavailable reason=database scope=admin",
        );
      });
    });

    it("keeps an unexpected error as it is", async () => {
      const bug = new TypeError("unexpected");
      findOne.mockRejectedValue(bug);

      expect(await errorOf(service.deletionStatusForUser("user-1"))).toBe(bug);
    });
  });
});
