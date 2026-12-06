import { Logger } from "@nestjs/common";

jest.mock("@nestjs/config", () => ({ ConfigService: class {} }));
jest.mock("@nestjs/typeorm", () => ({ InjectDataSource: () => () => undefined }));
jest.mock("@nestjs/schedule", () => ({ Interval: () => () => undefined }));

import {
  DELETION_MAX_ATTEMPTS,
  DELETION_RETRY_DELAY_MS,
  DeletionWorker,
} from "./deletion.worker";
import { DeletionJob } from "../entities/deletion-job.entity";
import { DeletionChallenge } from "../entities/deletion-challenge.entity";
import { EmailChangeChallenge } from "../entities/email-change-challenge.entity";
import { User } from "../entities/user.entity";
import { LoginChallenge } from "../../identity/authentication/entities/login-challenge.entity";
import { RegistrationConfirmation } from "../../identity/registration/entities/registration-confirmation.entity";
import { UserRole } from "../../access-control/rbac/entities/user-role.entity";
import type { EraseResult, UserDataEraser } from "../helpers/user-data-eraser";

const JOB_ID = "0123456789abcdef0123456789abcdef";
const USER_ID = "3f1c0c9e-8a43-4d1e-9a52-0b6f3c2a7d10";
const TOMBSTONE = "deleted.00112233445566778899aabbccddeeff@example.invalid";

describe("DeletionWorker", () => {
  let now: number;
  let jobs: Partial<DeletionJob>[];
  let query: Record<string, jest.Mock>;
  let manager: {
    createQueryBuilder: jest.Mock;
    update: jest.Mock;
    findOne: jest.Mock;
    delete: jest.Mock;
    exists: jest.Mock;
    query: jest.Mock;
  };
  let releaseUpdate: jest.Mock;
  let dataSource: { transaction: jest.Mock; manager: { update: jest.Mock } };
  let erasers: UserDataEraser[];
  let env: Record<string, string | undefined>;
  let worker: DeletionWorker;
  let stored: { user: Partial<User> | null; job: Partial<DeletionJob> | null };
  let log: jest.SpyInstance;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;

  beforeAll(() => {
    log = jest.spyOn(Logger.prototype, "log").mockImplementation();
    warn = jest.spyOn(Logger.prototype, "warn").mockImplementation();
    error = jest.spyOn(Logger.prototype, "error").mockImplementation();
  });

  afterAll(() => jest.restoreAllMocks());

  beforeEach(() => {
    now = Date.parse("2026-01-01T00:00:00Z");
    jest.spyOn(Date, "now").mockImplementation(() => now);
    jobs = [];
    query = {};
    for (const method of ["where", "orderBy", "limit", "setLock", "setOnLocked"]) {
      query[method] = jest.fn(() => query);
    }
    query.getOne = jest.fn(async () => jobs.shift() ?? null);
    stored = { user: null, job: null };
    manager = {
      createQueryBuilder: jest.fn(() => query),
      update: jest.fn(async (entity, _where, values) => {
        if (entity === DeletionJob && values.status === "running") {
          stored.job = { ...stored.job, ...values };
        }
        return { affected: 1 };
      }),
      findOne: jest.fn(async (entity) => (entity === User ? stored.user : stored.job)),
      delete: jest.fn().mockResolvedValue({ affected: 0 }),
      exists: jest.fn().mockResolvedValue(true),
      query: jest.fn().mockResolvedValue([]),
    };
    releaseUpdate = jest.fn().mockResolvedValue({ affected: 1 });
    dataSource = {
      transaction: jest.fn((work) => work(manager)),
      manager: { update: releaseUpdate },
    };
    erasers = [eraser("profile_photo")];
    env = {};
    worker = new DeletionWorker(
      dataSource as any,
      { all: () => erasers } as any,
      { get: (key: string) => env[key] } as any,
    );
    log.mockClear();
    warn.mockClear();
    error.mockClear();
  });

  afterEach(() => (Date.now as jest.Mock).mockRestore());

  function eraser(name: string, result: EraseResult = { status: "succeeded" }): UserDataEraser {
    return { name, eraseUserData: jest.fn().mockResolvedValue(result) };
  }

  function queue(overrides: Partial<DeletionJob> = {}) {
    const job = {
      id: JOB_ID,
      userId: USER_ID,
      status: "queued" as const,
      attempts: 0,
      tombstoneEmail: TOMBSTONE,
      ...overrides,
    };
    jobs.push(job);
    stored.job = job;
    stored.user = { id: USER_ID, status: "deleting" };
  }

  const updatesOf = (entity: unknown) =>
    manager.update.mock.calls.filter(([target]) => target === entity);
  const deletedEntities = () => manager.delete.mock.calls.map(([entity]) => entity);
  const logText = () =>
    [...log.mock.calls, ...warn.mock.calls, ...error.mock.calls]
      .map((call) => String(call[0]))
      .join("\n");

  describe("claim", () => {
    it("returns false when no job is due", async () => {
      await expect(worker.processNext()).resolves.toBe(false);

      expect(erasers[0].eraseUserData).not.toHaveBeenCalled();
    });

    it("takes a due queued job or an expired lease without waiting for locked rows", async () => {
      await worker.processNext();

      const [condition] = query.where.mock.calls[0];
      expect(condition).toContain("job.status = 'queued' AND job.next_attempt_at <= now()");
      expect(condition).toContain("job.status = 'running' AND job.lease_until < now()");
      expect(query.setLock).toHaveBeenCalledWith("pessimistic_write");
      expect(query.setOnLocked).toHaveBeenCalledWith("skip_locked");
    });

    it("sets running with a default lease of 300 seconds and counts the attempt", async () => {
      queue({ attempts: 2 });

      await worker.processNext();

      expect(updatesOf(DeletionJob)[0]).toEqual([
        DeletionJob,
        JOB_ID,
        {
          status: "running",
          attempts: 3,
          leaseUntil: new Date(now + 300_000),
          nextAttemptAt: null,
        },
      ]);
    });

    it("uses DELETION_WORKER_LEASE_SECONDS for the lease", async () => {
      env.DELETION_WORKER_LEASE_SECONDS = "60";
      queue();

      await worker.processNext();

      expect(updatesOf(DeletionJob)[0][2].leaseUntil).toEqual(new Date(now + 60_000));
    });

    it("fails an expired lease that already used every attempt", async () => {
      queue({ status: "running", attempts: DELETION_MAX_ATTEMPTS });

      await expect(worker.processNext()).resolves.toBe(true);

      expect(updatesOf(DeletionJob)).toEqual([
        [
          DeletionJob,
          JOB_ID,
          { status: "failed", leaseUntil: null, nextAttemptAt: null, lastErrorCode: "lease_expired" },
        ],
      ]);
      expect(erasers[0].eraseUserData).not.toHaveBeenCalled();
    });
  });

  describe("erasers", () => {
    it("calls every registered eraser in order with the user and the job", async () => {
      erasers = [eraser("profile_photo"), eraser("transformations")];
      queue();

      await worker.processNext();

      for (const registered of erasers) {
        expect(registered.eraseUserData).toHaveBeenCalledWith(USER_ID, JOB_ID);
      }
      const [first, second] = erasers.map(
        (registered) => (registered.eraseUserData as jest.Mock).mock.invocationCallOrder[0],
      );
      expect(first).toBeLessThan(second);
    });

    it("requeues a retryable failure for one minute and skips later erasers and finalization", async () => {
      erasers = [
        eraser("profile_photo", { status: "retryable_failure", code: "photo_storage_unavailable" }),
        eraser("transformations"),
      ];
      queue();

      await worker.processNext();

      expect(releaseUpdate).toHaveBeenCalledWith(
        DeletionJob,
        { id: JOB_ID, status: "running", leaseUntil: new Date(now + 300_000) },
        {
          status: "queued",
          leaseUntil: null,
          nextAttemptAt: new Date(now + DELETION_RETRY_DELAY_MS),
          lastErrorCode: "photo_storage_unavailable",
        },
      );
      expect(erasers[1].eraseUserData).not.toHaveBeenCalled();
      expect(updatesOf(User)).toEqual([]);
      expect(warn).toHaveBeenCalledWith(
        "User deletion retry scheduled code=photo_storage_unavailable attempt=1",
      );
    });

    it("fails the job after the fifth retryable failure and keeps the user deleting", async () => {
      erasers = [eraser("profile_photo", { status: "retryable_failure", code: "photo_storage_unavailable" })];
      queue({ attempts: DELETION_MAX_ATTEMPTS - 1 });

      await worker.processNext();

      expect(releaseUpdate.mock.calls[0][2]).toEqual({
        status: "failed",
        leaseUntil: null,
        nextAttemptAt: null,
        lastErrorCode: "photo_storage_unavailable",
      });
      expect(updatesOf(User)).toEqual([]);
      expect(error).toHaveBeenCalledWith(
        "User deletion job failed code=photo_storage_unavailable attempt=5",
      );
    });

    it("fails the job at once on a permanent failure", async () => {
      erasers = [eraser("profile_photo", { status: "permanent_failure", code: "photo_rejected" })];
      queue();

      await worker.processNext();

      expect(releaseUpdate.mock.calls[0][2]).toMatchObject({
        status: "failed",
        lastErrorCode: "photo_rejected",
      });
    });

    it("treats an eraser exception as retryable without logging its text", async () => {
      const throwing = eraser("profile_photo");
      (throwing.eraseUserData as jest.Mock).mockRejectedValue(new Error(`alice@gmail.com ${TOMBSTONE}`));
      erasers = [throwing];
      queue();

      await worker.processNext();

      expect(releaseUpdate.mock.calls[0][2]).toMatchObject({
        status: "queued",
        lastErrorCode: "profile_photo_exception",
      });
      expect(logText()).not.toContain("alice@gmail.com");
    });

    it("does not touch a job whose lease was taken over", async () => {
      erasers = [eraser("profile_photo", { status: "retryable_failure", code: "photo_storage_unavailable" })];
      releaseUpdate.mockResolvedValue({ affected: 0 });
      queue();

      await worker.processNext();

      expect(warn).toHaveBeenCalledWith("User deletion job skipped reason=lease_lost");
      expect(logText()).not.toContain("retry scheduled");
    });
  });

  describe("finalization", () => {
    it("locks the policy, then the user, then the job", async () => {
      queue();

      await worker.processNext();

      const lock = manager.query.mock.invocationCallOrder[0];
      const [userLookup, jobLookup] = manager.findOne.mock.invocationCallOrder;
      expect(manager.query.mock.calls[0][0]).toContain("FOR UPDATE");
      expect(lock).toBeLessThan(userLookup);
      expect(userLookup).toBeLessThan(jobLookup);
      expect(manager.findOne.mock.calls[0]).toEqual([
        User,
        expect.objectContaining({ lock: { mode: "pessimistic_write" } }),
      ]);
    });

    it("deletes every challenge and the remaining roles of the user", async () => {
      queue();

      await worker.processNext();

      expect(deletedEntities()).toEqual([
        RegistrationConfirmation,
        LoginChallenge,
        EmailChangeChallenge,
        DeletionChallenge,
        UserRole,
      ]);
      for (const [, where] of manager.delete.mock.calls) {
        expect(where).toEqual({ userId: USER_ID });
      }
    });

    it("does not delete from user_roles when the user has no roles", async () => {
      manager.exists.mockResolvedValue(false);
      queue();

      await worker.processNext();

      expect(deletedEntities()).not.toContain(UserRole);
    });

    it("anonymizes the user with the stored tombstone and completes the job", async () => {
      queue();

      await worker.processNext();

      expect(updatesOf(User)).toEqual([
        [
          User,
          { id: USER_ID },
          {
            email: TOMBSTONE,
            displayName: null,
            photoKey: null,
            passwordHash: null,
            status: "deleted",
            updatedAt: expect.any(Date),
          },
        ],
      ]);
      expect(updatesOf(DeletionJob).at(-1)).toEqual([
        DeletionJob,
        JOB_ID,
        {
          status: "succeeded",
          finishedAt: expect.any(Date),
          leaseUntil: null,
          nextAttemptAt: null,
          lastErrorCode: null,
        },
      ]);
      expect(log).toHaveBeenCalledWith("User deletion anonymization completed");
    });

    it("treats an already completed pair as success without changes", async () => {
      queue();
      manager.findOne.mockImplementation(async (entity) =>
        entity === User
          ? { id: USER_ID, status: "deleted" }
          : { id: JOB_ID, status: "succeeded" },
      );

      await worker.processNext();

      expect(updatesOf(User)).toEqual([]);
      expect(manager.delete).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith("User deletion anonymization already_completed");
    });

    it("skips finalization when another worker owns the lease", async () => {
      queue();
      manager.findOne.mockImplementation(async (entity) =>
        entity === User
          ? { id: USER_ID, status: "deleting" }
          : { id: JOB_ID, status: "running", leaseUntil: new Date(now + 1), tombstoneEmail: TOMBSTONE },
      );

      await worker.processNext();

      expect(updatesOf(User)).toEqual([]);
      expect(warn).toHaveBeenCalledWith("User deletion job skipped reason=lease_lost");
    });

    it("requeues the job when the final transaction fails", async () => {
      queue();
      dataSource.transaction
        .mockImplementationOnce((work) => work(manager))
        .mockRejectedValueOnce(new Error("connection lost"));

      await worker.processNext();

      expect(releaseUpdate.mock.calls[0][2]).toMatchObject({
        status: "queued",
        lastErrorCode: "finalization_failed",
      });
    });
  });

  describe("tick", () => {
    it("processes due jobs until none is left", async () => {
      queue();
      queue();

      await worker.tick();

      expect(query.getOne).toHaveBeenCalledTimes(3);
    });

    it("keeps running after a database error", async () => {
      dataSource.transaction.mockRejectedValue(new Error("connection refused"));

      await expect(worker.tick()).resolves.toBeUndefined();
      expect(error).toHaveBeenCalledWith("User deletion tick failed reason=database");
    });
  });

  it("never logs the job id, the user id or the tombstone", async () => {
    erasers = [eraser("profile_photo", { status: "retryable_failure", code: "photo_storage_unavailable" })];
    queue();
    await worker.processNext();
    erasers = [eraser("profile_photo")];
    queue();
    await worker.processNext();

    const text = logText();
    expect(text).not.toContain(JOB_ID);
    expect(text).not.toContain(USER_ID);
    expect(text).not.toContain(TOMBSTONE);
  });
});
