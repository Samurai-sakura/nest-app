import { HttpException, Logger } from "@nestjs/common";
import { QueryFailedError } from "typeorm";

jest.mock("@nestjs/config", () => ({ ConfigService: class {} }));
jest.mock("@nestjs/typeorm", () => ({
  InjectRepository: () => () => undefined,
  InjectDataSource: () => () => undefined,
}));

import { DeletionChallengeService } from "./deletion-challenge.service";
import { User } from "../entities/user.entity";
import { DeletionChallenge } from "../entities/deletion-challenge.entity";
import { DeletionJob } from "../entities/deletion-job.entity";
import { hashSecret } from "../../identity/confirmation/confirmation-secret";

const KEY = "unit-deletion-hmac-key-0123456789abcdef";
const USER_ID = "8d0f2c1e-1111-4e6b-9c0a-1d2e3f4a5b6c";
const CHALLENGE_ID = "3f2b8c1e-7a4d-4e6b-9c0a-1d2e3f4a5b6c";
const JOB_ID = "0123456789abcdef0123456789abcdef";
const OTHER_JOB_ID = "fedcba9876543210fedcba9876543210";
const CODE = "123456";
const LINK_SECRET = "A".repeat(43);

async function errorOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error as HttpException;
  }
  throw new Error("expected promise to reject");
}

const codeOf = (error: HttpException) =>
  (error.getResponse() as { code: string }).code;

describe("DeletionChallengeService.confirm", () => {
  let dataSource: { transaction: jest.Mock };
  let manager: {
    findOne: jest.Mock;
    insert: jest.Mock;
    update: jest.Mock;
    delete: jest.Mock;
    query: jest.Mock;
  };
  let user: Partial<User> | null;
  let challenge: Partial<DeletionChallenge> | null;
  let keyOwner: Partial<DeletionJob> | null;
  let userJob: Partial<DeletionJob> | null;
  let managerExists: boolean;
  let service: DeletionChallengeService;
  let log: jest.SpyInstance;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;

  const otp = (code = CODE) => ({ challengeId: CHALLENGE_ID, code });
  const link = (secret = LINK_SECRET) => ({ token: `${CHALLENGE_ID}.${secret}` });
  const challengeUpdates = () =>
    manager.update.mock.calls
      .filter(([entity, criteria]) => entity === DeletionChallenge && criteria === CHALLENGE_ID)
      .map(([, , values]) => values);
  const allLogs = () =>
    [...log.mock.calls, ...warn.mock.calls, ...error.mock.calls].map(([m]) => String(m));

  beforeAll(() => {
    log = jest.spyOn(Logger.prototype, "log").mockImplementation();
    warn = jest.spyOn(Logger.prototype, "warn").mockImplementation();
    error = jest.spyOn(Logger.prototype, "error").mockImplementation();
  });

  afterAll(() => jest.restoreAllMocks());

  beforeEach(() => {
    jest.clearAllMocks();
    user = { id: USER_ID, email: "abc@gmail.com", status: "active" };
    challenge = {
      id: CHALLENGE_ID,
      userId: USER_ID,
      method: "otp",
      secretHash: hashSecret(KEY, CODE),
      lastSentAt: new Date(),
      attempts: 0,
      consumedAt: null,
      consumedReason: null,
    };
    keyOwner = null;
    userJob = null;
    managerExists = true;

    manager = {
      findOne: jest.fn(async (entity, options) => {
        if (entity === User) return user;
        if (entity === DeletionChallenge) return challenge;
        if (entity === DeletionJob) return "id" in options.where ? keyOwner : userJob;
        return null;
      }),
      insert: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
      query: jest.fn(async (sql: string) =>
        sql.includes("EXISTS") ? [{ exists: managerExists }] : [],
      ),
    };
    dataSource = { transaction: jest.fn((work) => work(manager)) };

    const config = {
      getOrThrow: (key: string) => {
        if (key === "DELETION_CHALLENGE_HMAC_KEY") return KEY;
        throw new Error(`unexpected config ${key}`);
      },
    };
    service = new DeletionChallengeService(
      config as any,
      dataSource as any,
      {} as any,
      {} as any,
    );
  });

  it("accepts a valid OTP: creates a queued job, sets deleting and returns the receipt", async () => {
    const result = await service.confirm(USER_ID, JOB_ID, otp());

    expect(result).toEqual({
      jobId: JOB_ID,
      status: "queued",
      statusUrl: `/users/${USER_ID}/deletion-status`,
    });
    expect(manager.insert).toHaveBeenCalledWith(
      DeletionJob,
      expect.objectContaining({ id: JOB_ID, userId: USER_ID }),
    );
    expect(manager.update).toHaveBeenCalledWith(
      User,
      { id: USER_ID },
      expect.objectContaining({ status: "deleting" }),
    );
  });

  it("marks the challenge confirmed before the remaining challenges are consumed", async () => {
    await service.confirm(USER_ID, JOB_ID, otp());

    const calls = manager.update.mock.calls;
    const confirmedAt = calls.findIndex(
      ([entity, criteria, values]) =>
        entity === DeletionChallenge &&
        criteria === CHALLENGE_ID &&
        values.consumedReason === "confirmed",
    );
    const sweepAt = calls.findIndex(
      ([entity, criteria]) => entity === DeletionChallenge && typeof criteria === "object",
    );
    expect(confirmedAt).toBeGreaterThanOrEqual(0);
    expect(confirmedAt).toBeLessThan(sweepAt);
  });

  it("locks the RBAC policy before the user row", async () => {
    await service.confirm(USER_ID, JOB_ID, otp());

    const policyLock = manager.query.mock.invocationCallOrder[0];
    const userLock = manager.findOne.mock.invocationCallOrder[
      manager.findOne.mock.calls.findIndex(([entity]) => entity === User)
    ];
    expect(manager.query.mock.calls[0][0]).toContain("FOR UPDATE");
    expect(policyLock).toBeLessThan(userLock);
  });

  it("accepts a valid magic link", async () => {
    challenge = { ...challenge, method: "magic_link", secretHash: hashSecret(KEY, LINK_SECRET) };

    const result = await service.confirm(USER_ID, JOB_ID, link());

    expect(result.status).toBe("queued");
  });

  describe("idempotency", () => {
    it("returns the existing job for a repeated key without checking the challenge", async () => {
      keyOwner = { id: JOB_ID, userId: USER_ID, status: "running" };
      challenge = null;

      const result = await service.confirm(USER_ID, JOB_ID, otp("000000"));

      expect(result).toEqual({
        jobId: JOB_ID,
        status: "running",
        statusUrl: `/users/${USER_ID}/deletion-status`,
      });
      expect(manager.insert).not.toHaveBeenCalled();
      expect(manager.update).not.toHaveBeenCalled();
    });

    it("rejects a key that belongs to another user with 409", async () => {
      keyOwner = { id: JOB_ID, userId: "someone-else", status: "queued" };

      const failure = await errorOf(service.confirm(USER_ID, JOB_ID, otp()));

      expect(failure.getStatus()).toBe(409);
      expect(codeOf(failure)).toBe("idempotency_key_conflict");
      expect(manager.insert).not.toHaveBeenCalled();
    });

    it("retries once on a concurrent insert with the same key and returns the repeated job", async () => {
      const duplicate = new QueryFailedError("INSERT", [], {
        code: "23505",
        constraint: "pk_deletion_jobs",
      } as any);
      manager.insert.mockRejectedValueOnce(duplicate);
      dataSource.transaction
        .mockImplementationOnce((work) => work(manager))
        .mockImplementationOnce((work) => {
          keyOwner = { id: JOB_ID, userId: USER_ID, status: "queued" };
          return work(manager);
        });

      const result = await service.confirm(USER_ID, JOB_ID, otp());

      expect(result.jobId).toBe(JOB_ID);
      expect(dataSource.transaction).toHaveBeenCalledTimes(2);
    });

    it("returns the existing job and consumes the challenge as job_exists when the user already has another job", async () => {
      userJob = { id: OTHER_JOB_ID, userId: USER_ID, status: "failed" };

      const result = await service.confirm(USER_ID, JOB_ID, otp());

      expect(result).toMatchObject({ jobId: OTHER_JOB_ID, status: "failed" });
      expect(challengeUpdates()).toContainEqual(
        expect.objectContaining({ consumedReason: "job_exists" }),
      );
      expect(manager.insert).not.toHaveBeenCalled();
    });

    it("returns the existing job for a challenge already consumed as job_exists", async () => {
      challenge = { ...challenge, consumedAt: new Date(), consumedReason: "job_exists" };
      userJob = { id: OTHER_JOB_ID, userId: USER_ID, status: "queued" };

      const result = await service.confirm(USER_ID, JOB_ID, otp());

      expect(result.jobId).toBe(OTHER_JOB_ID);
    });
  });

  describe("challenge checks", () => {
    it.each([
      ["missing", () => (challenge = null)],
      ["of another method", () => (challenge = { ...challenge, method: "magic_link" })],
    ])("rejects a %s challenge with 400 invalid_challenge", async (_case, arrange) => {
      arrange();

      const failure = await errorOf(service.confirm(USER_ID, JOB_ID, otp()));

      expect(failure.getStatus()).toBe(400);
      expect(codeOf(failure)).toBe("invalid_challenge");
    });

    it.each([
      ["confirmed", 400, "invalid_challenge"],
      ["replaced", 400, "invalid_challenge"],
      ["user_inactive", 400, "invalid_challenge"],
      ["attempts_exhausted", 429, "attempts_exhausted"],
    ] as const)("rejects a challenge consumed as %s with %i", async (reason, status, code) => {
      challenge = { ...challenge, consumedAt: new Date(), consumedReason: reason };

      const failure = await errorOf(service.confirm(USER_ID, JOB_ID, otp()));

      expect(failure.getStatus()).toBe(status);
      expect(codeOf(failure)).toBe(code);
    });

    it("rejects an expired challenge with 400 challenge_expired", async () => {
      challenge = { ...challenge, lastSentAt: new Date(Date.now() - 601_000) };

      const failure = await errorOf(service.confirm(USER_ID, JOB_ID, otp()));

      expect(codeOf(failure)).toBe("challenge_expired");
      expect(manager.insert).not.toHaveBeenCalled();
    });

    it("consumes the challenge as user_inactive and returns 401 when the user is no longer active", async () => {
      user = { ...user, status: "blocked" };

      const failure = await errorOf(service.confirm(USER_ID, JOB_ID, otp()));

      expect(failure.getStatus()).toBe(401);
      expect(challengeUpdates()).toContainEqual(
        expect.objectContaining({ consumedReason: "user_inactive" }),
      );
      expect(manager.insert).not.toHaveBeenCalled();
    });

    it("returns 401 when the user row is missing", async () => {
      user = null;

      expect((await errorOf(service.confirm(USER_ID, JOB_ID, otp()))).getStatus()).toBe(401);
    });
  });

  describe("OTP attempts", () => {
    it("counts a wrong code and returns 400 invalid_code", async () => {
      const failure = await errorOf(service.confirm(USER_ID, JOB_ID, otp("000000")));

      expect(codeOf(failure)).toBe("invalid_code");
      expect(challengeUpdates()).toEqual([{ attempts: 1 }]);
    });

    it("still accepts a correct fifth code", async () => {
      challenge = { ...challenge, attempts: 4 };

      expect((await service.confirm(USER_ID, JOB_ID, otp())).status).toBe("queued");
    });

    it("consumes the challenge on the fifth wrong code with 400 attempts_exhausted", async () => {
      challenge = { ...challenge, attempts: 4 };

      const failure = await errorOf(service.confirm(USER_ID, JOB_ID, otp("000000")));

      expect(failure.getStatus()).toBe(400);
      expect(codeOf(failure)).toBe("attempts_exhausted");
      expect(challengeUpdates()).toEqual([
        expect.objectContaining({ attempts: 5, consumedReason: "attempts_exhausted" }),
      ]);
    });

    it("does not count a wrong magic link", async () => {
      challenge = { ...challenge, method: "magic_link", secretHash: hashSecret(KEY, LINK_SECRET) };

      const failure = await errorOf(service.confirm(USER_ID, JOB_ID, link("B".repeat(43))));

      expect(codeOf(failure)).toBe("invalid_code");
      expect(challengeUpdates()).toEqual([]);
    });
  });

  it("rejects removing the last active rbac@manage holder with 409", async () => {
    managerExists = false;

    const failure = await errorOf(service.confirm(USER_ID, JOB_ID, otp()));

    expect(failure.getStatus()).toBe(409);
  });

  it("returns 503 when the database fails", async () => {
    dataSource.transaction.mockRejectedValueOnce(
      Object.assign(new Error("connect ECONNREFUSED 10.0.0.1"), { code: "ECONNREFUSED" }),
    );

    const failure = await errorOf(service.confirm(USER_ID, JOB_ID, otp()));

    expect(failure.getStatus()).toBe(503);
    expect(codeOf(failure)).toBe("users_unavailable");
  });

  it("never logs identifiers, the receipt or the secret", async () => {
    await service.confirm(USER_ID, JOB_ID, otp());
    await errorOf(service.confirm(USER_ID, OTHER_JOB_ID, otp("000000")));

    for (const message of allLogs()) {
      for (const secret of [USER_ID, CHALLENGE_ID, JOB_ID, OTHER_JOB_ID, CODE, "abc@gmail.com"]) {
        expect(message).not.toContain(secret);
      }
    }
  });
});
