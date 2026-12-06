import { INestApplication, Logger } from "@nestjs/common";
import request from "supertest";
import { DataSource } from "typeorm";
import { RbacBootstrapService } from "../src/access-control/rbac/services/rbac-bootstrap.service";
import { TokenService } from "../src/identity/authentication/services/token.service";
import { DeletionSendLimiter } from "../src/users/services/deletion-send-limiter.service";
import { DeletionWorker } from "../src/users/services/deletion.worker";
import { createTestApp } from "./helpers/create-test-app";
import { resetRbac } from "./helpers/rbac";

const KEY = "0123456789abcdef0123456789abcdef";
const OTHER_KEY = "fedcba9876543210fedcba9876543210";
const TOMBSTONE = /^deleted\.[0-9a-f]{32}@example\.invalid$/;
const ALICE_EMAIL = "alice@gmail.com";

describe("Self user deletion (e2e)", () => {
  const mail = {
    sendDeletionOtp: jest.fn(),
    sendDeletionMagicLink: jest.fn(),
    sendOtp: jest.fn(),
    sendMagicLink: jest.fn(),
  };
  const logged: jest.SpyInstance[] = [];
  let app: INestApplication;
  let db: DataSource;
  let adminId: string;
  let aliceId: string;
  let bobId: string;

  async function startApp(method: "otp" | "magic_link") {
    process.env.DELETION_CONFIRMATION_METHOD = method;
    ({ app, db } = await createTestApp({ mail }));
  }

  beforeAll(async () => {
    for (const level of ["log", "warn", "error"] as const) {
      logged.push(jest.spyOn(Logger.prototype, level).mockImplementation());
    }
    await startApp("otp");
  });

  afterAll(async () => {
    await app.close();
    process.env.DELETION_CONFIRMATION_METHOD = "otp";
    jest.restoreAllMocks();
  });

  beforeEach(async () => {
    await db.query(`TRUNCATE users CASCADE`);
    await resetRbac(db);
    [{ id: adminId }, { id: aliceId }, { id: bobId }] = await db.query(
      `INSERT INTO users (email, status, password_hash, display_name) VALUES
         ('admin@gmail.com', 'active', 'hash', NULL),
         ($1, 'active', 'hash', 'Alice'),
         ('bob@gmail.com', 'active', 'hash', 'Bob')
       RETURNING id`,
      [ALICE_EMAIL],
    );
    process.env.RBAC_BOOTSTRAP_ADMIN_USER_ID = adminId;
    await app.get(RbacBootstrapService).bootstrap();
    process.env.RBAC_BOOTSTRAP_ADMIN_USER_ID = "";
    (app.get(DeletionSendLimiter) as unknown as { sends: Map<string, number[]> }).sends.clear();
    Object.values(mail).forEach((fn) => fn.mockReset());
    logged.forEach((spy) => spy.mockClear());
  });

  const http = () => request(app.getHttpServer());
  const cookie = (userId: string) =>
    `access_token=${app.get(TokenService).signPair(userId).accessToken}`;
  const start = (actor: string, target = actor) =>
    http().post(`/users/${target}/deletion-challenge`).set("Cookie", cookie(actor));
  const resend = (actor: string, challengeId: string, target = actor) =>
    http()
      .post(`/users/${target}/deletion-challenge/resend`)
      .set("Cookie", cookie(actor))
      .send({ challengeId });
  const confirmWith = (
    sessionCookie: string | null,
    target: string,
    body: object,
    key: string | null = KEY,
  ) => {
    let req = http().post(`/users/${target}/deletion-confirm`).send(body);
    if (sessionCookie !== null) req = req.set("Cookie", sessionCookie);
    if (key !== null) req = req.set("Idempotency-Key", key);
    return req;
  };
  const confirm = (actor: string, body: object, key: string | null = KEY, target = actor) =>
    confirmWith(cookie(actor), target, body, key);
  const status = (target: string, receipt: string) =>
    http().get(`/users/${target}/deletion-status`).set("Deletion-Receipt", receipt);

  const lastCode = (): string => mail.sendDeletionOtp.mock.lastCall[1];
  const wrong = (code: string) => (code === "000000" ? "000001" : "000000");
  const lastToken = () =>
    new URLSearchParams(
      new URL(mail.sendDeletionMagicLink.mock.lastCall[1]).hash.slice(1),
    ).get("token")!;

  const userRow = async (userId: string) =>
    (
      await db.query(
        `SELECT email, status, display_name, password_hash, photo_key FROM users WHERE id = $1`,
        [userId],
      )
    )[0];
  const challengeRow = async (id: string) =>
    (await db.query(`SELECT * FROM deletion_challenges WHERE id = $1`, [id]))[0];
  const jobs = () => db.query(`SELECT id, user_id, status FROM deletion_jobs ORDER BY created_at`);
  const roleCount = async (userId: string) =>
    (await db.query(`SELECT count(*)::int AS count FROM user_roles WHERE user_id = $1`, [userId]))[0]
      .count;
  const ageChallenges = (seconds: number) =>
    db.query(
      `UPDATE deletion_challenges SET last_sent_at = last_sent_at - make_interval(secs => $1)`,
      [seconds],
    );
  const logs = () => logged.flatMap((spy) => spy.mock.calls.map((call) => String(call[0])));

  async function startOtp(actor = aliceId) {
    const response = await start(actor).expect(202);
    return { challengeId: response.body.challengeId as string, code: lastCode() };
  }

  describe("initiation", () => {
    it("sends an OTP to the current email and answers 202 without the secret", async () => {
      const response = await start(aliceId).expect(202);

      expect(response.body).toEqual({
        confirmationRequired: true,
        method: "otp",
        challengeId: expect.any(String),
        expiresInSeconds: 600,
        resendAfterSeconds: 60,
      });
      expect(mail.sendDeletionOtp).toHaveBeenCalledWith(ALICE_EMAIL, expect.stringMatching(/^\d{6}$/));
      const text = JSON.stringify(response.body);
      expect(text).not.toContain(lastCode());
      expect(text).not.toContain(ALICE_EMAIL);

      const row = await challengeRow(response.body.challengeId);
      expect(row).toMatchObject({ user_id: aliceId, method: "otp", attempts: 0, consumed_at: null });
      expect(row.secret_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(row.secret_hash).not.toContain(lastCode());
    });

    it("answers 403 for another user's id before looking it up", async () => {
      const response = await start(aliceId, bobId).expect(403);

      expect(response.body.code).toBe("permission_denied");
      expect(mail.sendDeletionOtp).not.toHaveBeenCalled();
    });

    it("answers 403 without users@delete", async () => {
      await db.query(`DELETE FROM user_roles WHERE user_id = $1`, [bobId]);

      const response = await start(bobId).expect(403);

      expect(response.body.code).toBe("permission_denied");
      expect(mail.sendDeletionOtp).not.toHaveBeenCalled();
    });

    it("answers 401 without a session", async () => {
      await http().post(`/users/${aliceId}/deletion-challenge`).expect(401);
    });

    it("rejects a cross-origin request without the CSRF header", async () => {
      const response = await start(aliceId).set("Origin", "https://evil.example").expect(403);

      expect(response.body.code).toBe("csrf_rejected");
      expect(mail.sendDeletionOtp).not.toHaveBeenCalled();
    });

    it("answers 429 before 60 seconds and replaces the challenge after the pause", async () => {
      const first = await startOtp();

      const early = await start(aliceId).expect(429);
      expect(early.body).toMatchObject({ code: "resend_too_early", retryAfterSeconds: expect.any(Number) });

      await ageChallenges(61);
      const second = await startOtp();

      expect(second.challengeId).not.toBe(first.challengeId);
      expect(await challengeRow(first.challengeId)).toMatchObject({ consumed_reason: "replaced" });
      await confirm(aliceId, { challengeId: first.challengeId, code: first.code }).expect(400);
    });

    it("allows at most 5 emails per hour", async () => {
      for (let i = 0; i < 5; i++) {
        await start(aliceId).expect(202);
        await ageChallenges(61);
      }

      const response = await start(aliceId).expect(429);

      expect(response.body.code).toBe("rate_limited");
      expect(mail.sendDeletionOtp).toHaveBeenCalledTimes(5);
    });

    it("keeps the challenge and answers 503 with its id when SMTP fails", async () => {
      mail.sendDeletionOtp.mockRejectedValueOnce(Object.assign(new Error("down"), { code: "ECONNREFUSED" }));

      const response = await start(aliceId).expect(503);

      expect(response.body).toMatchObject({
        code: "email_delivery_failed",
        confirmationRequired: true,
        method: "otp",
        retryAfterSeconds: 60,
      });
      expect(await challengeRow(response.body.challengeId)).toMatchObject({ consumed_at: null });
      expect(JSON.stringify(response.body)).not.toContain(ALICE_EMAIL);
    });
  });

  describe("resend", () => {
    it("keeps the challengeId, replaces the secret and resets attempts", async () => {
      const { challengeId, code } = await startOtp();
      await confirm(aliceId, { challengeId, code: wrong(code) }).expect(400);
      await ageChallenges(61);

      const response = await resend(aliceId, challengeId).expect(202);

      expect(response.body.challengeId).toBe(challengeId);
      const newCode = lastCode();
      expect(await challengeRow(challengeId)).toMatchObject({ attempts: 0, consumed_at: null });
      if (newCode !== code) {
        await confirm(aliceId, { challengeId, code }).expect(400);
      }
      await confirm(aliceId, { challengeId, code: newCode }).expect(202);
    });

    it("answers 429 before 60 seconds", async () => {
      const { challengeId } = await startOtp();

      const response = await resend(aliceId, challengeId).expect(429);

      expect(response.body.code).toBe("resend_too_early");
    });

    it("answers 400 to a replaced or unknown challenge", async () => {
      const { challengeId } = await startOtp();
      await ageChallenges(61);
      await startOtp();
      await ageChallenges(61);

      expect((await resend(aliceId, challengeId).expect(400)).body.code).toBe("invalid_challenge");
      expect(
        (await resend(aliceId, "00000000-0000-4000-8000-000000000000").expect(400)).body.code,
      ).toBe("invalid_challenge");
    });

    it("answers 400 to a challenge of another user", async () => {
      const { challengeId } = await startOtp(bobId);
      await ageChallenges(61);

      expect((await resend(aliceId, challengeId).expect(400)).body.code).toBe("invalid_challenge");
    });
  });

  describe("confirmation", () => {
    it("accepts deletion: 202 receipt, deleting, roles removed, cookies cleared", async () => {
      const { challengeId, code } = await startOtp();

      const response = await confirm(aliceId, { challengeId, code }).expect(202);

      expect(response.body).toEqual({
        jobId: KEY,
        status: "queued",
        statusUrl: `/users/${aliceId}/deletion-status`,
      });
      const setCookie = ([] as string[]).concat(response.headers["set-cookie"] ?? []);
      expect(setCookie).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^access_token=;.*Path=\/;.*Expires=Thu, 01 Jan 1970/),
          expect.stringMatching(/^refresh_token=;.*Path=\/auth\/refresh;.*Expires=Thu, 01 Jan 1970/),
        ]),
      );
      expect(await userRow(aliceId)).toMatchObject({ email: ALICE_EMAIL, status: "deleting" });
      expect(await roleCount(aliceId)).toBe(0);
      expect(await jobs()).toEqual([{ id: KEY, user_id: aliceId, status: "queued" }]);
      expect(await challengeRow(challengeId)).toMatchObject({ consumed_reason: "confirmed" });
    });

    it("ends the session immediately and reports status by receipt", async () => {
      const session = cookie(aliceId);
      const { challengeId, code } = await startOtp();

      await confirmWith(session, aliceId, { challengeId, code }).expect(202);

      await http().get(`/users/${aliceId}`).set("Cookie", session).expect(401);
      const response = await status(aliceId, KEY).expect(200);
      expect(response.body).toMatchObject({ jobId: KEY, status: "queued", finishedAt: null });
    });

    it("lets the client learn the result after a lost 202 with the key it created", async () => {
      const session = cookie(aliceId);
      const { challengeId, code } = await startOtp();
      await confirmWith(session, aliceId, { challengeId, code }).expect(202);

      const retry = await confirmWith(session, aliceId, { challengeId, code }).expect(401);
      expect(retry.body.code).toBe("invalid_session");

      expect((await status(aliceId, KEY).expect(200)).body.status).toBe("queued");
      expect(await jobs()).toHaveLength(1);
    });

    it("requires a valid session: the email code alone is not enough", async () => {
      const { challengeId, code } = await startOtp();

      await confirmWith(null, aliceId, { challengeId, code }).expect(401);
      expect((await userRow(aliceId)).status).toBe("active");
    });

    it("answers 403 when the path is another user", async () => {
      const { challengeId, code } = await startOtp(bobId);

      await confirm(aliceId, { challengeId, code }, KEY, bobId).expect(403);
      expect((await userRow(bobId)).status).toBe("active");
    });

    it.each([
      ["missing", null],
      ["uppercase", KEY.toUpperCase()],
      ["short", KEY.slice(1)],
    ])("answers 400 to a %s Idempotency-Key", async (_case, key) => {
      const { challengeId, code } = await startOtp();

      const response = await confirm(aliceId, { challengeId, code }, key).expect(400);

      expect(response.body.code).toBe("invalid_idempotency_key");
    });

    it("answers 400 to a body with both variants", async () => {
      const { challengeId, code } = await startOtp();

      await confirm(aliceId, { challengeId, code, token: `${challengeId}.${"A".repeat(43)}` }).expect(400);
    });

    it("answers 409 when the key already belongs to another user", async () => {
      await db.query(
        `INSERT INTO deletion_jobs (id, user_id, tombstone_email) VALUES ($1, $2, $3)`,
        [KEY, bobId, `deleted.${"a".repeat(32)}@example.invalid`],
      );
      await db.query(`UPDATE users SET status = 'deleting' WHERE id = $1`, [bobId]);
      const { challengeId, code } = await startOtp();

      const response = await confirm(aliceId, { challengeId, code }).expect(409);

      expect(response.body.code).toBe("idempotency_key_conflict");
      expect((await userRow(aliceId)).status).toBe("active");
    });

    it("answers 400 to an expired challenge", async () => {
      const { challengeId, code } = await startOtp();
      await ageChallenges(601);

      const response = await confirm(aliceId, { challengeId, code }).expect(400);

      expect(response.body.code).toBe("challenge_expired");
    });

    it("accepts a correct fifth code", async () => {
      const { challengeId, code } = await startOtp();
      for (let i = 0; i < 4; i++) {
        await confirm(aliceId, { challengeId, code: wrong(code) }).expect(400);
      }

      await confirm(aliceId, { challengeId, code }).expect(202);
    });

    it("consumes the challenge on the fifth wrong code, then answers 429", async () => {
      const { challengeId, code } = await startOtp();
      for (let i = 0; i < 4; i++) {
        expect((await confirm(aliceId, { challengeId, code: wrong(code) }).expect(400)).body.code).toBe(
          "invalid_code",
        );
      }

      const fifth = await confirm(aliceId, { challengeId, code: wrong(code) }).expect(400);
      expect(fifth.body.code).toBe("attempts_exhausted");

      const next = await confirm(aliceId, { challengeId, code }).expect(429);
      expect(next.body.code).toBe("attempts_exhausted");
      expect((await userRow(aliceId)).status).toBe("active");
    });

    it("refuses to delete the last active rbac@manage holder and keeps the challenge usable", async () => {
      await db.query(
        `INSERT INTO user_roles (user_id, role_id) SELECT $1, id FROM roles WHERE name = 'user'`,
        [adminId],
      );
      const { challengeId, code } = await startOtp(adminId);

      const response = await confirm(adminId, { challengeId, code }).expect(409);

      expect(response.body.code).toBe("last_rbac_manager");
      expect((await userRow(adminId)).status).toBe("active");
      expect(await roleCount(adminId)).toBe(2);
      expect(await jobs()).toEqual([]);
      expect(await challengeRow(challengeId)).toMatchObject({ consumed_at: null, attempts: 0 });
    });

    it("answers 401 to initiation and resend after acceptance", async () => {
      const session = cookie(aliceId);
      const { challengeId, code } = await startOtp();
      await confirmWith(session, aliceId, { challengeId, code }).expect(202);

      await http().post(`/users/${aliceId}/deletion-challenge`).set("Cookie", session).expect(401);
      await http()
        .post(`/users/${aliceId}/deletion-challenge/resend`)
        .set("Cookie", session)
        .send({ challengeId })
        .expect(401);
    });

    it("consumes other pending challenges of the user", async () => {
      await http()
        .post(`/users/${aliceId}/email-change`)
        .set("Cookie", cookie(aliceId))
        .send({ newEmail: "alice.new@gmail.com" });
      const { challengeId, code } = await startOtp();

      await confirm(aliceId, { challengeId, code }).expect(202);

      const [{ open }] = await db.query(
        `SELECT count(*)::int AS open FROM email_change_challenges WHERE user_id = $1 AND consumed_at IS NULL`,
        [aliceId],
      );
      expect(open).toBe(0);
    });
  });

  describe("completion", () => {
    it("anonymizes the user after the worker and frees the old email for a new account", async () => {
      const { challengeId, code } = await startOtp();
      await confirm(aliceId, { challengeId, code }).expect(202);

      await app.get(DeletionWorker).processNext();

      const row = await userRow(aliceId);
      expect(row).toEqual({
        email: expect.stringMatching(TOMBSTONE),
        status: "deleted",
        display_name: null,
        password_hash: null,
        photo_key: null,
      });
      const done = await status(aliceId, KEY).expect(200);
      expect(done.body).toMatchObject({ status: "succeeded", finishedAt: expect.any(String) });

      const registration = await http()
        .post("/auth/register")
        .send({ email: ALICE_EMAIL, password: "Passw0rd1" });
      expect([201, 202]).toContain(registration.status);
      const [fresh] = await db.query(`SELECT id FROM users WHERE email = $1`, [ALICE_EMAIL]);
      expect(fresh.id).not.toBe(aliceId);
      expect(await roleCount(fresh.id)).toBeLessThanOrEqual(1);
      expect(await challengeRow(challengeId)).toBeUndefined();
    });

    it("keeps the old email taken while deletion is in progress", async () => {
      const { challengeId, code } = await startOtp();
      await confirm(aliceId, { challengeId, code }).expect(202);

      await http()
        .post("/auth/register")
        .send({ email: ALICE_EMAIL, password: "Passw0rd1" })
        .expect(409);
    });
  });

  describe("audit", () => {
    it("logs the flow without ids, key, email or secret", async () => {
      const { challengeId, code } = await startOtp();
      await confirm(aliceId, { challengeId, code: wrong(code) }).expect(400);
      await confirm(aliceId, { challengeId, code }).expect(202);
      await status(aliceId, KEY).expect(200);

      const text = logs().join("\n");
      expect(text).toContain("Deletion challenge sent");
      expect(text).toContain("User deletion accepted scope=self");
      for (const secret of [aliceId, challengeId, KEY, OTHER_KEY, ALICE_EMAIL, code]) {
        expect(text).not.toContain(secret);
      }
    });
  });

  describe("magic link", () => {
    beforeAll(async () => {
      await app.close();
      await startApp("magic_link");
    });

    afterAll(async () => {
      await app.close();
      await startApp("otp");
    });

    it("sends a link with the token in the fragment and accepts it by POST", async () => {
      await start(aliceId).expect(202);
      const link = new URL(mail.sendDeletionMagicLink.mock.lastCall[1]);
      expect(mail.sendDeletionMagicLink.mock.lastCall[0]).toBe(ALICE_EMAIL);
      expect(link.pathname).toBe(`/users/${aliceId}/deletion-confirm`);
      expect(link.search).toBe("");

      await confirm(aliceId, { token: lastToken() }).expect(202);
      expect((await userRow(aliceId)).status).toBe("deleting");
    });

    it("serves the confirmation page by GET without changing state", async () => {
      await start(aliceId).expect(202);

      const page = await http().get(`/users/${aliceId}/deletion-confirm`).expect(200);

      expect(page.headers["content-type"]).toContain("text/html");
      expect(page.headers["cache-control"]).toBe("no-store");
      expect(page.headers["referrer-policy"]).toBe("no-referrer");
      expect(page.text).toContain("Idempotency-Key");
      expect((await userRow(aliceId)).status).toBe("active");
      expect(await jobs()).toEqual([]);
    });

    it("does not count a wrong link and rejects an OTP body for a link challenge", async () => {
      const { body } = await start(aliceId).expect(202);
      const token = lastToken();
      const forged = `${token.split(".")[0]}.${"B".repeat(43)}`;

      expect((await confirm(aliceId, { token: forged }).expect(400)).body.code).toBe("invalid_code");
      expect(
        (await confirm(aliceId, { challengeId: body.challengeId, code: "123456" }).expect(400)).body.code,
      ).toBe("invalid_challenge");
      expect(await challengeRow(body.challengeId)).toMatchObject({ attempts: 0, consumed_at: null });
    });
  });
});
