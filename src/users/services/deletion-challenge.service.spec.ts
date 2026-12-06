import { HttpException, Logger } from "@nestjs/common";

jest.mock("@nestjs/config", () => ({ ConfigService: class {} }));
jest.mock("@nestjs/typeorm", () => ({
  InjectRepository: () => () => undefined,
  InjectDataSource: () => () => undefined,
}));

import { DeletionChallengeService } from "./deletion-challenge.service";
import { DeletionSendLimiter } from "./deletion-send-limiter.service";
import { User } from "../entities/user.entity";
import { DeletionChallenge } from "../entities/deletion-challenge.entity";
import { DeletionJob } from "../entities/deletion-job.entity";
import { hashSecret } from "../../identity/confirmation/confirmation-secret";

const KEY = "unit-deletion-hmac-key-0123456789abcdef";
const USER_ID = "8d0f2c1e-1111-4e6b-9c0a-1d2e3f4a5b6c";
const CHALLENGE_ID = "3f2b8c1e-7a4d-4e6b-9c0a-1d2e3f4a5b6c";
const NEW_CHALLENGE_ID = "5a6b7c8d-2222-4e6b-9c0a-1d2e3f4a5b6c";
const EMAIL = "abc@gmail.com";
const ORIGIN = "http://localhost:3200";

async function errorOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error as HttpException;
  }
  throw new Error("expected promise to reject");
}

const bodyOf = (error: HttpException) => error.getResponse() as Record<string, unknown>;

describe("DeletionChallengeService start and resend", () => {
  const config: Record<string, string> = {};
  let mail: { sendDeletionOtp: jest.Mock; sendDeletionMagicLink: jest.Mock };
  let dataSource: { transaction: jest.Mock };
  let manager: {
    findOne: jest.Mock;
    update: jest.Mock;
    save: jest.Mock;
    create: jest.Mock;
  };
  let user: Partial<User> | null;
  let active: Partial<DeletionChallenge> | null;
  let byId: Partial<DeletionChallenge> | null;
  let job: Partial<DeletionJob> | null;
  let limiter: DeletionSendLimiter;
  let service: DeletionChallengeService;
  let log: jest.SpyInstance;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;

  const lastOtp = (): string => mail.sendDeletionOtp.mock.lastCall[1];
  const savedHash = (): string => manager.save.mock.lastCall[0].secretHash;
  const challengeUpdates = () =>
    manager.update.mock.calls
      .filter(([entity]) => entity === DeletionChallenge)
      .map(([, id, values]) => ({ id, ...values }));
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
    Object.assign(config, {
      DELETION_CONFIRMATION_METHOD: "otp",
      DELETION_CHALLENGE_HMAC_KEY: KEY,
      FRONTEND_ORIGIN: ORIGIN,
    });
    user = { id: USER_ID, email: EMAIL, status: "active" };
    active = null;
    byId = null;
    job = null;

    manager = {
      findOne: jest.fn(async (entity, { where }) => {
        if (entity === User) return where.id === USER_ID ? user : null;
        if (entity === DeletionChallenge) {
          if ("id" in where) return where.userId === USER_ID && where.id === byId?.id ? byId : null;
          return where.userId === USER_ID ? active : null;
        }
        if (entity === DeletionJob) return where.userId === USER_ID ? job : null;
        return null;
      }),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      create: jest.fn((_entity, values) => ({ ...values })),
      save: jest.fn(async (values) => ({ ...values, id: NEW_CHALLENGE_ID })),
    };
    dataSource = { transaction: jest.fn((work) => work(manager)) };
    mail = {
      sendDeletionOtp: jest.fn().mockResolvedValue(undefined),
      sendDeletionMagicLink: jest.fn().mockResolvedValue(undefined),
    };
    limiter = new DeletionSendLimiter();

    service = new DeletionChallengeService(
      { getOrThrow: (key: string) => config[key] } as any,
      dataSource as any,
      limiter,
      mail as any,
    );
  });

  describe("start", () => {
    it("creates an OTP challenge, stores only its HMAC and mails the code to the current email", async () => {
      const result = await service.start(USER_ID);

      expect(result).toEqual({
        confirmationRequired: true,
        method: "otp",
        challengeId: NEW_CHALLENGE_ID,
        expiresInSeconds: 600,
        resendAfterSeconds: 60,
      });
      expect(mail.sendDeletionOtp).toHaveBeenCalledWith(EMAIL, expect.stringMatching(/^\d{6}$/));
      expect(manager.create).toHaveBeenCalledWith(DeletionChallenge, {
        userId: USER_ID,
        method: "otp",
        secretHash: hashSecret(KEY, lastOtp()),
        lastSentAt: expect.any(Date),
      });
      expect(savedHash()).not.toContain(lastOtp());
      expect(JSON.stringify(result)).not.toContain(lastOtp());
    });

    it("sends a magic link with the token in the URL fragment", async () => {
      config.DELETION_CONFIRMATION_METHOD = "magic_link";

      const result = await service.start(USER_ID);

      expect(result.method).toBe("magic_link");
      const [to, link] = mail.sendDeletionMagicLink.mock.lastCall;
      expect(to).toBe(EMAIL);
      const url = new URL(link);
      expect(`${url.origin}${url.pathname}`).toBe(`${ORIGIN}/users/${USER_ID}/deletion-confirm`);
      expect(url.search).toBe("");
      const token = new URLSearchParams(url.hash.slice(1)).get("token")!;
      const [challengeId, secret] = token.split(".");
      expect(challengeId).toBe(NEW_CHALLENGE_ID);
      expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(savedHash()).toBe(hashSecret(KEY, secret));
    });

    it("locks the user, then the open challenge, then the job", async () => {
      await service.start(USER_ID);

      const entities = manager.findOne.mock.calls.map(([entity]) => entity);
      expect(entities).toEqual([User, DeletionChallenge, DeletionJob]);
      for (const [, options] of manager.findOne.mock.calls) {
        expect(options.lock).toEqual({ mode: "pessimistic_write" });
      }
    });

    it("replaces an open challenge after the pause before inserting the new one", async () => {
      active = { id: CHALLENGE_ID, userId: USER_ID, lastSentAt: new Date(Date.now() - 61_000) };

      await service.start(USER_ID);

      expect(challengeUpdates()).toEqual([
        { id: CHALLENGE_ID, consumedAt: expect.any(Date), consumedReason: "replaced" },
      ]);
      expect(manager.update.mock.invocationCallOrder[0]).toBeLessThan(
        manager.save.mock.invocationCallOrder[0],
      );
    });

    it("answers 429 resend_too_early within 60 seconds without writing or mailing", async () => {
      active = { id: CHALLENGE_ID, userId: USER_ID, lastSentAt: new Date(Date.now() - 20_000) };

      const failure = await errorOf(service.start(USER_ID));

      expect(failure.getStatus()).toBe(429);
      expect(bodyOf(failure)).toMatchObject({ code: "resend_too_early", retryAfterSeconds: 40 });
      expect(manager.update).not.toHaveBeenCalled();
      expect(manager.save).not.toHaveBeenCalled();
      expect(mail.sendDeletionOtp).not.toHaveBeenCalled();
    });

    it("answers 409 when a job exists, even within the resend pause", async () => {
      job = { id: "0123456789abcdef0123456789abcdef", userId: USER_ID, status: "queued" };
      active = { id: CHALLENGE_ID, userId: USER_ID, lastSentAt: new Date() };

      const failure = await errorOf(service.start(USER_ID));

      expect(failure.getStatus()).toBe(409);
      expect(bodyOf(failure).code).toBe("deletion_job_exists");
      expect(manager.save).not.toHaveBeenCalled();
      expect(mail.sendDeletionOtp).not.toHaveBeenCalled();
    });

    it.each([
      ["missing", null],
      ["blocked", { id: USER_ID, email: EMAIL, status: "blocked" as const }],
      ["deleting", { id: USER_ID, email: EMAIL, status: "deleting" as const }],
    ])("answers 401 for a %s user", async (_case, row) => {
      user = row;

      const failure = await errorOf(service.start(USER_ID));

      expect(failure.getStatus()).toBe(401);
      expect(mail.sendDeletionOtp).not.toHaveBeenCalled();
    });

    it("allows at most 5 emails per hour and leaves the open challenge intact on the sixth", async () => {
      for (let i = 0; i < 5; i++) {
        await service.start(USER_ID);
      }
      active = { id: CHALLENGE_ID, userId: USER_ID, lastSentAt: new Date(Date.now() - 61_000) };
      manager.update.mockClear();
      manager.save.mockClear();

      const failure = await errorOf(service.start(USER_ID));

      expect(failure.getStatus()).toBe(429);
      expect(bodyOf(failure).code).toBe("rate_limited");
      expect(manager.update).not.toHaveBeenCalled();
      expect(manager.save).not.toHaveBeenCalled();
      expect(mail.sendDeletionOtp).toHaveBeenCalledTimes(5);
    });

    it("counts a failed delivery towards the hourly limit", async () => {
      mail.sendDeletionOtp.mockRejectedValue(Object.assign(new Error("down"), { code: "ECONNREFUSED" }));
      for (let i = 0; i < 5; i++) {
        await errorOf(service.start(USER_ID));
      }

      expect(bodyOf(await errorOf(service.start(USER_ID))).code).toBe("rate_limited");
    });

    it("keeps the challenge and answers 503 with its id when SMTP fails", async () => {
      mail.sendDeletionOtp.mockRejectedValueOnce(
        Object.assign(new Error(`rejected ${EMAIL}`), { code: "EENVELOPE" }),
      );

      const failure = await errorOf(service.start(USER_ID));

      expect(failure.getStatus()).toBe(503);
      expect(bodyOf(failure)).toMatchObject({
        code: "email_delivery_failed",
        confirmationRequired: true,
        method: "otp",
        challengeId: NEW_CHALLENGE_ID,
        retryAfterSeconds: 60,
      });
      expect(manager.save).toHaveBeenCalled();
      expect(allLogs().join("\n")).toContain("errorCode=EENVELOPE");
      expect(allLogs().join("\n")).not.toContain(EMAIL);
    });

    it("answers 503 users_unavailable and mails nothing when the transaction fails", async () => {
      dataSource.transaction.mockRejectedValueOnce(
        Object.assign(new Error(`Key (user_id)=(${USER_ID}) already exists`), { code: "23505" }),
      );

      const failure = await errorOf(service.start(USER_ID));

      expect(failure.getStatus()).toBe(503);
      expect(bodyOf(failure).code).toBe("users_unavailable");
      expect(mail.sendDeletionOtp).not.toHaveBeenCalled();
      expect(allLogs().join("\n")).toContain("errorCode=23505");
      expect(allLogs().join("\n")).not.toContain(USER_ID);
    });
  });

  describe("resend", () => {
    beforeEach(() => {
      byId = {
        id: CHALLENGE_ID,
        userId: USER_ID,
        method: "otp",
        secretHash: hashSecret(KEY, "111111"),
        lastSentAt: new Date(Date.now() - 61_000),
        attempts: 3,
        consumedAt: null,
        consumedReason: null,
      };
    });

    it("replaces the secret in place, resets attempts and mails the new code", async () => {
      const result = await service.resend(USER_ID, CHALLENGE_ID);

      expect(result).toEqual({
        confirmationRequired: true,
        method: "otp",
        challengeId: CHALLENGE_ID,
        expiresInSeconds: 600,
        resendAfterSeconds: 60,
      });
      expect(challengeUpdates()).toEqual([
        {
          id: CHALLENGE_ID,
          secretHash: hashSecret(KEY, lastOtp()),
          attempts: 0,
          lastSentAt: expect.any(Date),
        },
      ]);
      expect(manager.save).not.toHaveBeenCalled();
      expect(mail.sendDeletionOtp).toHaveBeenCalledWith(EMAIL, lastOtp());
    });

    it("looks the challenge up by id and owner under a lock", async () => {
      await service.resend(USER_ID, CHALLENGE_ID);

      expect(manager.findOne).toHaveBeenCalledWith(DeletionChallenge, {
        where: { id: CHALLENGE_ID, userId: USER_ID },
        lock: { mode: "pessimistic_write" },
      });
    });

    it("keeps the challenge method even when the configured method changed", async () => {
      config.DELETION_CONFIRMATION_METHOD = "magic_link";

      await service.resend(USER_ID, CHALLENGE_ID);

      expect(mail.sendDeletionOtp).toHaveBeenCalled();
      expect(mail.sendDeletionMagicLink).not.toHaveBeenCalled();
    });

    it("resends an expired challenge, restarting its TTL", async () => {
      byId = { ...byId, lastSentAt: new Date(Date.now() - 3_600_000) };

      await service.resend(USER_ID, CHALLENGE_ID);

      expect(mail.sendDeletionOtp).toHaveBeenCalled();
    });

    it("answers 400 invalid_challenge to an unknown or foreign challenge", async () => {
      byId = null;

      const failure = await errorOf(service.resend(USER_ID, CHALLENGE_ID));

      expect(failure.getStatus()).toBe(400);
      expect(bodyOf(failure).code).toBe("invalid_challenge");
    });

    it.each([
      ["confirmed", 400, "invalid_challenge"],
      ["replaced", 400, "invalid_challenge"],
      ["user_inactive", 400, "invalid_challenge"],
      ["attempts_exhausted", 429, "attempts_exhausted"],
      ["job_exists", 409, "deletion_job_exists"],
    ] as const)("answers %s with %i %s", async (reason, status, code) => {
      byId = { ...byId, consumedAt: new Date(), consumedReason: reason };

      const failure = await errorOf(service.resend(USER_ID, CHALLENGE_ID));

      expect(failure.getStatus()).toBe(status);
      expect(bodyOf(failure).code).toBe(code);
      expect(manager.update).not.toHaveBeenCalled();
      expect(mail.sendDeletionOtp).not.toHaveBeenCalled();
    });

    it("answers 429 resend_too_early within 60 seconds", async () => {
      byId = { ...byId, lastSentAt: new Date(Date.now() - 30_000) };

      const failure = await errorOf(service.resend(USER_ID, CHALLENGE_ID));

      expect(bodyOf(failure)).toMatchObject({ code: "resend_too_early", retryAfterSeconds: 30 });
      expect(manager.update).not.toHaveBeenCalled();
    });

    it("answers 401 for a user who is no longer active", async () => {
      user = { ...user, status: "blocked" };

      expect((await errorOf(service.resend(USER_ID, CHALLENGE_ID))).getStatus()).toBe(401);
      expect(mail.sendDeletionOtp).not.toHaveBeenCalled();
    });

    it("shares the hourly limit with start", async () => {
      for (let i = 0; i < 5; i++) {
        await service.start(USER_ID);
      }

      const failure = await errorOf(service.resend(USER_ID, CHALLENGE_ID));

      expect(bodyOf(failure).code).toBe("rate_limited");
      expect(manager.update).not.toHaveBeenCalledWith(
        DeletionChallenge,
        CHALLENGE_ID,
        expect.anything(),
      );
    });

    it("keeps the new secret and answers 503 with the challenge id when SMTP fails", async () => {
      mail.sendDeletionOtp.mockRejectedValueOnce(Object.assign(new Error("down"), { code: "ETIMEDOUT" }));

      const failure = await errorOf(service.resend(USER_ID, CHALLENGE_ID));

      expect(bodyOf(failure)).toMatchObject({
        code: "email_delivery_failed",
        method: "otp",
        challengeId: CHALLENGE_ID,
        retryAfterSeconds: 60,
      });
      expect(challengeUpdates()).toHaveLength(1);
    });
  });

  it("never logs identifiers, the email or the secret", async () => {
    await service.start(USER_ID);
    const code = lastOtp();
    active = { id: NEW_CHALLENGE_ID, userId: USER_ID, lastSentAt: new Date() };
    await errorOf(service.start(USER_ID));
    byId = null;
    await errorOf(service.resend(USER_ID, CHALLENGE_ID));

    for (const message of allLogs()) {
      for (const secret of [USER_ID, CHALLENGE_ID, NEW_CHALLENGE_ID, EMAIL, code]) {
        expect(message).not.toContain(secret);
      }
    }
  });
});
