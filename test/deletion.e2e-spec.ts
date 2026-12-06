import { INestApplication, Logger } from "@nestjs/common";
import request from "supertest";
import { DataSource } from "typeorm";
import { RbacBootstrapService } from "../src/access-control/rbac/services/rbac-bootstrap.service";
import { TokenService } from "../src/identity/authentication/services/token.service";
import { setUserStatus } from "./helpers/users";
import { createTestApp } from "./helpers/create-test-app";
import { resetRbac } from "./helpers/rbac";

const MISSING_ID = "00000000-0000-4000-8000-000000000000";
const KEY = "0123456789abcdef0123456789abcdef";
const OTHER_KEY = "fedcba9876543210fedcba9876543210";
const TOMBSTONE = /^deleted\.[0-9a-f]{32}@example\.invalid$/;

describe("Admin user deletion (e2e)", () => {
  const logged: jest.SpyInstance[] = [];
  let app: INestApplication;
  let db: DataSource;
  let adminId: string;
  let aliceId: string;
  let bobId: string;

  beforeAll(async () => {
    for (const level of ["log", "warn", "error"] as const) {
      logged.push(jest.spyOn(Logger.prototype, level).mockImplementation());
    }
    ({ app, db } = await createTestApp());
  });

  afterAll(async () => {
    await app.close();
    jest.restoreAllMocks();
  });

  beforeEach(async () => {
    await db.query(`TRUNCATE users CASCADE`);
    await resetRbac(db);
    [{ id: adminId }, { id: aliceId }, { id: bobId }] = await db.query(
      `INSERT INTO users (email, status, password_hash, display_name) VALUES
         ('admin@gmail.com', 'active', 'hash', NULL),
         ('alice@gmail.com', 'active', 'hash', 'Alice'),
         ('bob@gmail.com', 'active', 'hash', 'Bob')
       RETURNING id`,
    );
    process.env.RBAC_BOOTSTRAP_ADMIN_USER_ID = adminId;
    await app.get(RbacBootstrapService).bootstrap();
    process.env.RBAC_BOOTSTRAP_ADMIN_USER_ID = "";
    logged.forEach((spy) => spy.mockClear());
  });

  const http = () => request(app.getHttpServer());
  const tokens = (userId: string) => app.get(TokenService).signPair(userId);
  const remove = (actor: string, target: string, key: string | null = KEY) => {
    const req = http()
      .delete(`/users/${target}`)
      .set("Cookie", `access_token=${tokens(actor).accessToken}`);
    return key === null ? req : req.set("Idempotency-Key", key);
  };

  const user = async (userId: string) =>
    (await db.query(`SELECT email, status FROM users WHERE id = $1`, [userId]))[0];
  const jobs = () =>
    db.query(
      `SELECT id, user_id, status, attempts, next_attempt_at, lease_until, last_error_code, tombstone_email
       FROM deletion_jobs ORDER BY created_at`,
    );
  const roleCount = async (userId: string) =>
    (
      await db.query(`SELECT count(*)::int AS count FROM user_roles WHERE user_id = $1`, [userId])
    )[0].count;
  const setStatus = (userId: string, status: string) => setUserStatus(db, userId, status);
  const logs = () => logged.flatMap((spy) => spy.mock.calls.map((call) => String(call[0])));

  // роль с users@delete и users@delete_any, но без rbac@manage
  async function grantDeleteAny(userId: string) {
    const [{ id: roleId }] = await db.query(
      `INSERT INTO roles (name) VALUES ('deleter') RETURNING id`,
    );
    const [{ id: grantId }] = await db.query(
      `INSERT INTO grants (role_id, permission_id)
       SELECT $1, id FROM permissions WHERE name = 'users'
       RETURNING id`,
      [roleId],
    );
    await db.query(
      `INSERT INTO grant_actions (grant_id, permission_action_id)
       SELECT $1, pa.id FROM permission_actions pa
       JOIN permissions p ON p.id = pa.permission_id
       WHERE p.name = 'users' AND pa.name IN ('delete', 'delete_any')`,
      [grantId],
    );
    await db.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)`, [userId, roleId]);
  }

  describe("acceptance", () => {
    it("answers 202 with the job receipt and nothing else", async () => {
      const response = await remove(adminId, bobId).expect(202);

      expect(response.body).toEqual({
        jobId: KEY,
        status: "queued",
        statusUrl: `/users/${bobId}/deletion-status`,
      });
      const text = JSON.stringify(response.body);
      expect(text).not.toContain("bob@gmail.com");
      expect(text).not.toContain("example.invalid");
    });

    it("creates a queued job and sets deleting in one step, keeping the email until the end", async () => {
      await remove(adminId, bobId).expect(202);

      const [job] = await jobs();
      expect(job).toMatchObject({
        id: KEY,
        user_id: bobId,
        status: "queued",
        attempts: 0,
        lease_until: null,
        last_error_code: null,
      });
      expect(job.next_attempt_at).not.toBeNull();
      expect(job.tombstone_email).toMatch(TOMBSTONE);
      expect(await user(bobId)).toEqual({ email: "bob@gmail.com", status: "deleting" });
      expect(await roleCount(bobId)).toBe(0);
    });

    it.each(["pending", "blocked"])("accepts a %s target", async (status) => {
      await setStatus(bobId, status);

      await remove(adminId, bobId).expect(202);

      expect((await user(bobId)).status).toBe("deleting");
    });

    it("ends access and refresh of the target immediately", async () => {
      const bob = tokens(bobId);

      await remove(adminId, bobId).expect(202);

      await http()
        .get(`/users/${bobId}`)
        .set("Cookie", `access_token=${bob.accessToken}`)
        .expect(401);
      await http()
        .post("/auth/refresh")
        .set("Cookie", `refresh_token=${bob.refreshToken}`)
        .expect(401);
    });

    it("consumes every pending challenge of the target", async () => {
      for (const table of ["login_challenges", "deletion_challenges"]) {
        await db.query(
          `INSERT INTO ${table} (user_id, method, secret_hash, last_sent_at)
           VALUES ($1, 'otp', 'hash', now())`,
          [bobId],
        );
      }
      await db.query(
        `INSERT INTO email_change_challenges (user_id, new_email, method, secret_hash, last_sent_at)
         VALUES ($1, 'bob.new@gmail.com', 'otp', 'hash', now())`,
        [bobId],
      );
      await db.query(
        `INSERT INTO registration_confirmations (user_id, method, secret_hash, expires_at)
         VALUES ($1, 'otp', 'hash', now() + interval '10 minutes')`,
        [bobId],
      );

      await remove(adminId, bobId).expect(202);

      for (const table of ["login_challenges", "email_change_challenges", "deletion_challenges"]) {
        const [challenge] = await db.query(
          `SELECT consumed_at, consumed_reason FROM ${table} WHERE user_id = $1`,
          [bobId],
        );
        expect(challenge.consumed_at).not.toBeNull();
        expect(challenge.consumed_reason).toBe("user_inactive");
      }
      const [confirmation] = await db.query(
        `SELECT consumed_at FROM registration_confirmations WHERE user_id = $1`,
        [bobId],
      );
      expect(confirmation.consumed_at).not.toBeNull();
    });
  });

  describe("access", () => {
    it("answers 403 self_confirmation_required for the actor's own id", async () => {
      const response = await remove(adminId, adminId).expect(403);

      expect(response.body.code).toBe("self_confirmation_required");
      expect(await jobs()).toEqual([]);
      expect((await user(adminId)).status).toBe("active");
    });

    it("answers the same 403 for an existing and a missing user without users@delete_any", async () => {
      const existing = await remove(aliceId, bobId).expect(403);
      const missing = await remove(aliceId, MISSING_ID).expect(403);

      expect(existing.body).toEqual(missing.body);
      expect(existing.body.code).toBe("permission_denied");
      expect(await jobs()).toEqual([]);
      expect((await user(bobId)).status).toBe("active");
    });

    it("answers 403 self_confirmation_required to a user with only users@delete", async () => {
      const response = await remove(aliceId, aliceId).expect(403);

      expect(response.body.code).toBe("self_confirmation_required");
    });

    it("answers 404 only after both permissions", async () => {
      const response = await remove(adminId, MISSING_ID).expect(404);

      expect(response.body.code).toBe("user_not_found");
    });

    it("answers 401 without a session", async () => {
      await http().delete(`/users/${bobId}`).set("Idempotency-Key", KEY).expect(401);
    });

    it("answers 401 to a session of a user who is no longer active", async () => {
      await setStatus(adminId, "blocked");

      await remove(adminId, bobId).expect(401);
      expect(await jobs()).toEqual([]);
    });
  });

  describe("validation", () => {
    it.each([
      ["a missing key", null],
      ["an uppercase key", KEY.toUpperCase()],
      ["a short key", KEY.slice(1)],
      ["a non-hex key", "z".repeat(32)],
    ])("answers 400 invalid_idempotency_key to %s", async (_case, key) => {
      const response = await remove(adminId, bobId, key).expect(400);

      expect(response.body.code).toBe("invalid_idempotency_key");
      expect(await jobs()).toEqual([]);
    });

    it("answers 400 to a userId that is not a UUID", async () => {
      await remove(adminId, "not-a-uuid").expect(400);
    });
  });

  describe("idempotency", () => {
    it("returns the same job for a repeated key without a second process", async () => {
      await remove(adminId, bobId).expect(202);
      const [before] = await jobs();

      const response = await remove(adminId, bobId).expect(202);

      expect(response.body.jobId).toBe(KEY);
      expect(await jobs()).toEqual([before]);
    });

    it("returns the existing jobId for another key of the same user", async () => {
      await remove(adminId, bobId).expect(202);

      const response = await remove(adminId, bobId, OTHER_KEY).expect(202);

      expect(response.body.jobId).toBe(KEY);
      expect(await jobs()).toHaveLength(1);
    });

    it("answers 409 when the key already belongs to another user", async () => {
      await remove(adminId, bobId).expect(202);

      const response = await remove(adminId, aliceId).expect(409);

      expect(response.body.code).toBe("idempotency_key_conflict");
      expect((await user(aliceId)).status).toBe("active");
      expect(await roleCount(aliceId)).toBe(1);
      expect(await jobs()).toHaveLength(1);
    });

    it("lets parallel requests with different keys share one job", async () => {
      const responses = await Promise.all([
        remove(adminId, bobId, KEY),
        remove(adminId, bobId, OTHER_KEY),
      ]);

      expect(responses.map((r) => r.status)).toEqual([202, 202]);
      const [job] = await jobs();
      expect(await jobs()).toHaveLength(1);
      expect(responses.map((r) => r.body.jobId)).toEqual([job.id, job.id]);
    });

    it("lets parallel requests with the same key share one job", async () => {
      const responses = await Promise.all([remove(adminId, bobId), remove(adminId, bobId)]);

      expect(responses.map((r) => r.status)).toEqual([202, 202]);
      expect(responses.map((r) => r.body.jobId)).toEqual([KEY, KEY]);
      expect(await jobs()).toHaveLength(1);
    });
  });

  describe("failed job", () => {
    it("requeues the same job without a new tombstone", async () => {
      await remove(adminId, bobId).expect(202);
      await db.query(
        `UPDATE deletion_jobs
         SET status = 'failed', attempts = 5, next_attempt_at = NULL, last_error_code = 'storage_unavailable'
         WHERE id = $1`,
        [KEY],
      );
      const [failed] = await jobs();

      const response = await remove(adminId, bobId, OTHER_KEY).expect(202);

      expect(response.body).toMatchObject({ jobId: KEY, status: "queued" });
      const [job] = await jobs();
      expect(job).toMatchObject({
        id: KEY,
        status: "queued",
        attempts: 0,
        lease_until: null,
        last_error_code: null,
        tombstone_email: failed.tombstone_email,
      });
      expect(job.next_attempt_at).not.toBeNull();
      expect((await user(bobId)).status).toBe("deleting");
      expect(logs()).toContain("User deletion requeued scope=admin");
    });
  });

  describe("consistency", () => {
    it.each(["deleting", "deleted"])(
      "answers 503 deletion_inconsistent for a %s target without a job",
      async (status) => {
        await setStatus(bobId, status);

        const response = await remove(adminId, bobId).expect(503);

        expect(response.body.code).toBe("deletion_inconsistent");
        expect(await jobs()).toEqual([]);
        expect(logs()).toContain(
          `User deletion inconsistent reason=job_missing status=${status} scope=admin`,
        );
      },
    );

    it("refuses to delete the last active user with rbac@manage", async () => {
      await grantDeleteAny(aliceId);

      const response = await remove(aliceId, adminId).expect(409);

      expect(response.body.code).toBe("last_rbac_manager");
      expect((await user(adminId)).status).toBe("active");
      expect(await roleCount(adminId)).toBe(1);
      expect(await jobs()).toEqual([]);
    });
  });

  describe("audit", () => {
    it("logs the outcome without ids, key, email or tombstone", async () => {
      await remove(adminId, bobId).expect(202);
      await remove(adminId, bobId).expect(202);
      await remove(adminId, aliceId).expect(409);

      const deletionLogs = logs().filter((message) => message.startsWith("User deletion"));
      expect(deletionLogs).toEqual([
        "User deletion accepted scope=admin",
        "User deletion repeated scope=admin",
        "User deletion rejected reason=idempotency_key_conflict scope=admin",
      ]);
      const [{ tombstone_email: tombstone }] = await jobs();
      for (const message of deletionLogs) {
        for (const secret of [KEY, adminId, aliceId, bobId, "bob@gmail.com", tombstone]) {
          expect(message).not.toContain(secret);
        }
      }
    });
  });

  describe("status", () => {
    const STATUS_FIELDS = ["createdAt", "finishedAt", "jobId", "status", "updatedAt"];
    const status = (target: string) => http().get(`/users/${target}/deletion-status`);
    const byReceipt = (target: string, receipt: string) =>
      status(target).set("Deletion-Receipt", receipt);
    const asAdmin = (actor: string, target: string) =>
      status(target).set("Cookie", `access_token=${tokens(actor).accessToken}`);

    beforeEach(async () => {
      await remove(adminId, bobId).expect(202);
      logged.forEach((spy) => spy.mockClear());
    });

    describe("self by receipt", () => {
      it("answers 200 with the minimal status after the session has ended", async () => {
        const response = await byReceipt(bobId, KEY).expect(200);

        expect(Object.keys(response.body).sort()).toEqual(STATUS_FIELDS);
        expect(response.body).toMatchObject({ jobId: KEY, status: "queued", finishedAt: null });
        const text = JSON.stringify(response.body);
        expect(text).not.toContain(bobId);
        expect(text).not.toContain("bob@gmail.com");
        expect(text).not.toContain("example.invalid");
      });

      it("does not read the auth cookie when the receipt is sent", async () => {
        await byReceipt(bobId, KEY).set("Cookie", "access_token=garbage").expect(200);
      });

      it("reports finishedAt for a succeeded job", async () => {
        await db.query(
          `UPDATE deletion_jobs SET status = 'succeeded', next_attempt_at = NULL, finished_at = now() WHERE id = $1`,
          [KEY],
        );

        const response = await byReceipt(bobId, KEY).expect(200);

        expect(response.body.status).toBe("succeeded");
        expect(response.body.finishedAt).not.toBeNull();
      });

      it("answers the same 404 for an unknown receipt and a receipt of another user", async () => {
        const unknown = await byReceipt(bobId, OTHER_KEY).expect(404);
        const foreign = await byReceipt(aliceId, KEY).expect(404);

        expect(foreign.body).toEqual(unknown.body);
        expect(unknown.body.code).toBe("deletion_job_not_found");
      });

      it.each([
        ["uppercase", KEY.toUpperCase()],
        ["short", KEY.slice(1)],
        ["empty", ""],
      ])("answers 400 to a %s receipt", async (_case, receipt) => {
        const response = await byReceipt(bobId, receipt).expect(400);

        expect(response.body.code).toBe("invalid_deletion_receipt");
      });

      it("does not log the receipt or the user id", async () => {
        await byReceipt(bobId, KEY).expect(200);
        await byReceipt(aliceId, KEY).expect(404);

        const text = logs().join("\n");
        expect(text).not.toContain(KEY);
        expect(text).not.toContain(bobId);
      });
    });

    describe("admin", () => {
      it("answers 200 with the status of a foreign target", async () => {
        const response = await asAdmin(adminId, bobId).expect(200);

        expect(Object.keys(response.body).sort()).toEqual(STATUS_FIELDS);
        expect(response.body).toMatchObject({ jobId: KEY, status: "queued" });
      });

      it("answers 403 self_confirmation_required for the actor's own id", async () => {
        const response = await asAdmin(adminId, adminId).expect(403);

        expect(response.body.code).toBe("self_confirmation_required");
      });

      it("answers the same 403 for an existing and a missing target without users@delete_any", async () => {
        const existing = await asAdmin(aliceId, bobId).expect(403);
        const missing = await asAdmin(aliceId, MISSING_ID).expect(403);

        expect(existing.body).toEqual(missing.body);
        expect(existing.body.code).toBe("permission_denied");
      });

      it("answers 404 for a missing target only after both permissions", async () => {
        const response = await asAdmin(adminId, MISSING_ID).expect(404);

        expect(response.body.code).toBe("deletion_job_not_found");
      });

      it("answers 404 for a target without a job", async () => {
        const response = await asAdmin(adminId, aliceId).expect(404);

        expect(response.body.code).toBe("deletion_job_not_found");
      });

      it("answers 401 without a session and without a receipt", async () => {
        await status(bobId).expect(401);
      });

      it("answers 401 to the session of the deleting user itself", async () => {
        await asAdmin(bobId, bobId).expect(401);
      });
    });
  });
});
