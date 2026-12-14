import { INestApplication, Logger } from "@nestjs/common";
import { getStorageToken } from "@nestjs/throttler";
import request from "supertest";
import { DataSource } from "typeorm";
import { RbacBootstrapService } from "../src/access-control/rbac/services/rbac-bootstrap.service";
import { TokenService } from "../src/identity/authentication/services/token.service";
import { UserListLimiter } from "../src/users/services/user-list-limiter.service";
import {
  cursorWindow,
  encodeUserListCursor,
  parseCursorKeyRing,
} from "../src/users/helpers/user-list-cursor";
import { parseUserListQuery } from "../src/users/helpers/user-list-query";
import { createTestApp } from "./helpers/create-test-app";
import { resetRbac } from "./helpers/rbac";

const PROFILE_FIELDS = ["createdAt", "displayName", "email", "id", "photoUrl", "status", "updatedAt"];
const TOMBSTONE = `deleted.${"a".repeat(32)}@example.invalid`;

interface Seed {
  email: string;
  status?: string;
  displayName?: string | null;
  photoKey?: string | null;
  createdAt?: string;
}

describe("Admin user list (e2e)", () => {
  const logged: jest.SpyInstance[] = [];
  let app: INestApplication;
  let db: DataSource;
  let adminId: string;
  let memberId: string;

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
    [{ id: adminId }, { id: memberId }] = await db.query(
      `INSERT INTO users (email, status, password_hash, created_at) VALUES
         ('admin@gmail.com', 'active', 'hash', '2020-01-01T00:00:00Z'),
         ('member@gmail.com', 'active', 'hash', '2020-01-01T00:00:01Z')
       RETURNING id`,
    );
    process.env.RBAC_BOOTSTRAP_ADMIN_USER_ID = adminId;
    await app.get(RbacBootstrapService).bootstrap();
    process.env.RBAC_BOOTSTRAP_ADMIN_USER_ID = "";
    (app.get(UserListLimiter) as unknown as { requests: Map<string, number[]> }).requests.clear();
    const throttlerStorage = app.get(getStorageToken()) as {
      storage: Map<string, unknown>;
      hitExpirations: Map<string, unknown>;
    };
    throttlerStorage.storage.clear();
    throttlerStorage.hitExpirations.clear();
    logged.forEach((spy) => spy.mockClear());
  });

  const http = () => request(app.getHttpServer());
  const cookie = (userId: string) =>
    `access_token=${app.get(TokenService).signPair(userId).accessToken}`;
  const list = (query: Record<string, string | string[]> = {}, actor = adminId) =>
    http().get("/admin/users").query(query).set("Cookie", cookie(actor));
  const logs = () => logged.flatMap((spy) => spy.mock.calls.map((call) => String(call[0])));

  async function seed(rows: Seed[]): Promise<string[]> {
    const ids: string[] = [];
    for (const row of rows) {
      const deleted = row.status === "deleted";
      const [{ id }] = await db.query(
        `INSERT INTO users (email, status, password_hash, display_name, photo_key, created_at)
         VALUES ($1, $2, $3, $4, $5, COALESCE($6::timestamptz, now()))
         RETURNING id`,
        [
          row.email,
          row.status ?? "active",
          deleted ? null : "hash",
          deleted ? null : (row.displayName ?? null),
          deleted ? null : (row.photoKey ?? null),
          row.createdAt ?? null,
        ],
      );
      ids.push(id);
    }
    return ids;
  }

  async function walk(query: Record<string, string>) {
    const ids: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const response = await list(cursor ? { ...query, cursor } : query).expect(200);
      ids.push(...response.body.items.map((item: { id: string }) => item.id));
      cursor = response.body.nextCursor;
      pages++;
    } while (cursor && pages < 100);
    return { ids, pages };
  }

  const expectedOrder = async (orderBy: string, where = "TRUE") =>
    (await db.query(`SELECT id FROM users WHERE ${where} ORDER BY ${orderBy}`)).map(
      (row: { id: string }) => row.id,
    );

  const ring = () => {
    const result = parseCursorKeyRing(
      process.env.USER_LIST_CURSOR_HMAC_KEYS,
      process.env.USER_LIST_CURSOR_ACTIVE_KEY_ID,
    );
    if (!result.ok) throw new Error(result.reason);
    return result.ring;
  };

  describe("access", () => {
    it("answers 401 without a session", async () => {
      await http().get("/admin/users").expect(401);
    });

    it("answers 401 to a session of an actor who is no longer active", async () => {
      await db.query(`UPDATE users SET status = 'blocked' WHERE id = $1`, [adminId]);

      await list().expect(401);
    });

    it("answers 403 without users@list before validating the query", async () => {
      const response = await list({ limit: "0", unknown: "1" }, memberId).expect(403);

      expect(response.body.code).toBe("permission_denied");
    });

    it("does not let users@read_any replace users@list", async () => {
      await db.query(
        `INSERT INTO grant_actions (grant_id, permission_action_id)
         SELECT g.id, pa.id FROM grants g
         JOIN roles r ON r.id = g.role_id AND r.name = 'user'
         JOIN permission_actions pa ON pa.permission_id = g.permission_id AND pa.name = 'read_any'`,
      );

      await list({}, memberId).expect(403);
    });
  });

  describe("first page", () => {
    it("returns 20 safe profiles by default, newest first, with a cursor", async () => {
      await seed(
        Array.from({ length: 25 }, (_, i) => ({
          email: `user${i}@gmail.com`,
          createdAt: `2026-01-01T00:00:${String(i).padStart(2, "0")}Z`,
        })),
      );

      const response = await list().expect(200);

      expect(response.body.items).toHaveLength(20);
      expect(response.body.nextCursor).toEqual(expect.any(String));
      expect(Object.keys(response.body).sort()).toEqual(["items", "nextCursor"]);
      expect(response.body.items[0].email).toBe("user24@gmail.com");
      for (const item of response.body.items) {
        expect(Object.keys(item).sort()).toEqual(PROFILE_FIELDS);
      }
      const text = JSON.stringify(response.body);
      expect(text).not.toMatch(/password|photo_key|photoKey|totalCount|roles/i);
    });

    it("returns the full email and the canonical fields for every status", async () => {
      const ids = await seed([
        { email: "pending@gmail.com", status: "pending", displayName: "P", photoKey: "p.webp" },
        { email: "active@gmail.com", status: "active", displayName: "A", photoKey: "a.webp" },
        { email: "blocked@gmail.com", status: "blocked", displayName: "B" },
        { email: "deleting@gmail.com", status: "deleting", displayName: "D", photoKey: "d.webp" },
        { email: TOMBSTONE, status: "deleted" },
      ]);

      const { body } = await list({ limit: "100" }).expect(200);

      const byId = new Map(body.items.map((item: { id: string }) => [item.id, item]));
      expect(byId.get(ids[0])).toMatchObject({ email: "pending@gmail.com", status: "pending" });
      expect(byId.get(ids[1])).toMatchObject({
        email: "active@gmail.com",
        displayName: "A",
        photoUrl: `${process.env.PUBLIC_API_BASE_URL}/users/${ids[1]}/photo`,
      });
      expect(byId.get(ids[2])).toMatchObject({ status: "blocked", photoUrl: null });
      expect(byId.get(ids[3])).toMatchObject({ status: "deleting", displayName: "D", photoUrl: null });
      expect(byId.get(ids[4])).toMatchObject({
        status: "deleted",
        email: TOMBSTONE,
        displayName: null,
        photoUrl: null,
      });
    });

    it("returns an empty page with a null cursor when nothing matches", async () => {
      const { body } = await list({ status: "deleted" }).expect(200);

      expect(body).toEqual({ items: [], nextCursor: null });
    });
  });

  describe("traversal", () => {
    beforeEach(async () => {
      await seed([
        ...Array.from({ length: 7 }, (_, i) => ({
          email: `same${i}@gmail.com`,
          createdAt: "2026-03-01T12:00:00.123456Z",
        })),
        { email: "micro1@gmail.com", createdAt: "2026-03-02T00:00:00.000100Z" },
        { email: "micro2@gmail.com", createdAt: "2026-03-02T00:00:00.000200Z" },
        { email: "micro3@gmail.com", createdAt: "2026-03-02T00:00:00.000300Z" },
        ...Array.from({ length: 4 }, (_, i) => ({
          email: `later${i}@gmail.com`,
          createdAt: `2026-04-0${i + 1}T00:00:00Z`,
        })),
      ]);
    });

    it.each([
      [{ sort: "createdAt", order: "desc" }, `created_at DESC, id DESC`],
      [{ sort: "createdAt", order: "asc" }, `created_at ASC, id ASC`],
      [{ sort: "id", order: "desc" }, `id DESC, created_at DESC`],
      [{ sort: "id", order: "asc" }, `id ASC, created_at ASC`],
    ])("walks %p in full order without repeats or gaps", async (params, orderBy) => {
      const { ids, pages } = await walk({ ...params, limit: "2" });

      expect(ids).toEqual(await expectedOrder(orderBy));
      expect(new Set(ids).size).toBe(ids.length);
      expect(pages).toBe(Math.ceil(16 / 2));
    });

    it("splits users created in the same microsecond across pages without repeats", async () => {
      const { ids } = await walk({ limit: "3", order: "asc" });

      const same = await expectedOrder("id ASC", `email LIKE 'same%'`);
      expect(ids.filter((id) => same.includes(id))).toEqual(same);
    });

    it("keeps users that differ only by microseconds apart", async () => {
      const { ids } = await walk({ limit: "1", order: "asc" });

      const micro = await expectedOrder("created_at ASC", `email LIKE 'micro%'`);
      expect(ids.filter((id) => micro.includes(id))).toEqual(micro);
    });

    it("does not return an empty trailing page", async () => {
      const first = await list({ limit: "8" }).expect(200);
      const second = await list({ limit: "8", cursor: first.body.nextCursor }).expect(200);

      expect(second.body.items).toHaveLength(8);
      expect(second.body.nextCursor).toBeNull();
    });

    it.each(["asc", "desc"])(
      "leaves users registered after the first page out of the current %s pass",
      async (order) => {
        const first = await list({ limit: "3", order }).expect(200);
        const [lateId] = await seed([{ email: "late@gmail.com" }]);

        const rest: string[] = first.body.items.map((item: { id: string }) => item.id);
        let cursor = first.body.nextCursor;
        while (cursor) {
          const page = await list({ limit: "3", order, cursor }).expect(200);
          rest.push(...page.body.items.map((item: { id: string }) => item.id));
          cursor = page.body.nextCursor;
        }

        expect(rest).not.toContain(lateId);
        expect(rest).toHaveLength(16);
        const fresh = await list({ limit: "100", order }).expect(200);
        expect(fresh.body.items.map((item: { id: string }) => item.id)).toContain(lateId);
      },
    );

    it("drops a user who stops matching the filter between pages", async () => {
      const first = await list({ status: "active", limit: "2", order: "asc" }).expect(200);
      const ahead = await expectedOrder("created_at ASC, id ASC", `status = 'active'`);
      await db.query(`UPDATE users SET status = 'blocked' WHERE id = $1`, [ahead[3]]);

      const { body } = await list({
        status: "active",
        limit: "2",
        order: "asc",
        cursor: first.body.nextCursor,
      }).expect(200);

      expect(body.items.map((item: { id: string }) => item.id)).toEqual([ahead[2], ahead[4]]);
    });
  });

  describe("search and filter", () => {
    let ids: string[];

    beforeEach(async () => {
      ids = await seed([
        { email: "alice@gmail.com", displayName: "Alice Smith", createdAt: "2026-05-01T00:00:00Z" },
        { email: "alina@gmail.com", displayName: "Alina", status: "blocked", createdAt: "2026-05-02T00:00:00Z" },
        { email: "pct%x@gmail.com", displayName: "Percent", createdAt: "2026-05-03T00:00:00Z" },
        { email: "pctax@gmail.com", displayName: "Plain", createdAt: "2026-05-04T00:00:00Z" },
        { email: "us_er@gmail.com", displayName: "Under", createdAt: "2026-05-05T00:00:00Z" },
        { email: "usxer@gmail.com", displayName: "Other", createdAt: "2026-05-06T00:00:00Z" },
        { email: "yolka@gmail.com", displayName: "Ёлка Иванова", createdAt: "2026-05-07T00:00:00Z" },
      ]);
    });

    const emails = (body: { items: { email: string }[] }) =>
      body.items.map((item) => item.email).sort();

    it("finds an email prefix after trimming and lower-casing", async () => {
      const { body } = await list({ searchBy: "email", q: "  ALI " }).expect(200);

      expect(emails(body)).toEqual(["alice@gmail.com", "alina@gmail.com"]);
    });

    it.each([
      ["pct%", ["pct%x@gmail.com"]],
      ["us_", ["us_er@gmail.com"]],
    ])("treats %p literally, not as a wildcard", async (q, expected) => {
      const { body } = await list({ searchBy: "email", q }).expect(200);

      expect(emails(body)).toEqual(expected);
    });

    it("finds a display name prefix regardless of case and Unicode form", async () => {
      const { body } = await list({ searchBy: "displayName", q: "ёлк".normalize("NFD") }).expect(200);

      expect(emails(body)).toEqual(["yolka@gmail.com"]);
    });

    it("does not match the middle of a name", async () => {
      const { body } = await list({ searchBy: "displayName", q: "Smith" }).expect(200);

      expect(body.items).toEqual([]);
    });

    it("finds an exact id", async () => {
      const { body } = await list({ searchBy: "id", q: ids[0] }).expect(200);

      expect(emails(body)).toEqual(["alice@gmail.com"]);
    });

    it("returns an empty page for an id that is not a uuid", async () => {
      const { body } = await list({ searchBy: "id", q: "user_42" }).expect(200);

      expect(body).toEqual({ items: [], nextCursor: null });
    });

    it("combines a search with a status filter", async () => {
      const { body } = await list({ searchBy: "email", q: "ali", status: "blocked" }).expect(200);

      expect(emails(body)).toEqual(["alina@gmail.com"]);
    });

    it("pages through search results", async () => {
      const { ids: found } = await walk({ searchBy: "email", q: "ali", limit: "1" });

      expect(found).toHaveLength(2);
    });
  });

  describe("validation", () => {
    it.each<[string, Record<string, string | string[]>]>([
      ["an unknown parameter", { page: "2" }],
      ["a repeated parameter", { status: ["active", "blocked"] }],
      ["limit above 100", { limit: "101" }],
      ["limit 0", { limit: "0" }],
      ["an unknown sort", { sort: "password_hash" }],
      ["a short email prefix", { searchBy: "email", q: "al" }],
      ["q without searchBy", { q: "alice" }],
    ])("answers 400 validation_failed to %s", async (_case, query) => {
      const response = await list(query).expect(400);

      expect(response.body.code).toBe("validation_failed");
    });
  });

  describe("cursor", () => {
    beforeEach(async () => {
      await seed(
        Array.from({ length: 5 }, (_, i) => ({
          email: `c${i}@gmail.com`,
          createdAt: `2026-06-0${i + 1}T00:00:00Z`,
        })),
      );
    });

    const firstCursor = async (query: Record<string, string> = { limit: "2" }) =>
      (await list(query).expect(200)).body.nextCursor as string;

    it("rejects a tampered cursor", async () => {
      const cursor = await firstCursor();
      const [body, signature] = cursor.split(".");
      const payload = JSON.parse(Buffer.from(body, "base64url").toString());
      payload.lastTieBreaker = memberId;
      const tampered = `${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${signature}`;

      const response = await list({ limit: "2", cursor: tampered }).expect(400);

      expect(response.body.code).toBe("invalid_cursor");
    });

    it.each<[string, Record<string, string>]>([
      ["another limit", { limit: "3" }],
      ["another status", { limit: "2", status: "active" }],
      ["another order", { limit: "2", order: "asc" }],
      ["another sort", { limit: "2", sort: "id" }],
      ["a search", { limit: "2", searchBy: "email", q: "c1@" }],
    ])("rejects a cursor reused with %s", async (_case, query) => {
      const cursor = await firstCursor();

      const response = await list({ ...query, cursor }).expect(400);

      expect(response.body.code).toBe("invalid_cursor");
    });

    it("rejects an expired cursor", async () => {
      const query = parseUserListQuery({ limit: "2" }).query;
      const cursor = encodeUserListCursor(ring(), query, {
        snapshotAt: "2027-01-01T00:00:00.000000Z",
        lastSortValue: "2026-06-05T00:00:00.000000Z",
        lastTieBreaker: adminId,
        ...cursorWindow(new Date(Date.now() - 15 * 60 * 1000 - 1000)),
      });

      expect((await list({ limit: "2", cursor }).expect(400)).body.code).toBe("invalid_cursor");
    });

    it("accepts a cursor signed by the previous key during rotation", async () => {
      const previous = { ...ring(), activeKid: "e2e0" };
      const query = parseUserListQuery({ limit: "2" }).query;
      const cursor = encodeUserListCursor(previous, query, {
        snapshotAt: "2027-01-01T00:00:00.000000Z",
        lastSortValue: "2026-06-05T00:00:00.000000Z",
        lastTieBreaker: "00000000-0000-4000-8000-000000000000",
        ...cursorWindow(new Date()),
      });

      const { body } = await list({ limit: "2", cursor }).expect(200);

      expect(body.items.map((item: { email: string }) => item.email)).toEqual([
        "c3@gmail.com",
        "c2@gmail.com",
      ]);
    });

    it("rejects a cursor signed by a key outside the ring", async () => {
      const foreign = parseCursorKeyRing(`e2e1:${"z".repeat(40)}`, "e2e1");
      if (!foreign.ok) throw new Error("ring");
      const cursor = encodeUserListCursor(foreign.ring, parseUserListQuery({ limit: "2" }).query, {
        snapshotAt: "2027-01-01T00:00:00.000000Z",
        lastSortValue: "2026-06-04T00:00:00.000000Z",
        lastTieBreaker: adminId,
        ...cursorWindow(new Date()),
      });

      expect((await list({ limit: "2", cursor }).expect(400)).body.code).toBe("invalid_cursor");
    });

    it("does not carry PII in the cursor", async () => {
      await seed([
        { email: "piiperson1@gmail.com", displayName: "Pii One" },
        { email: "piiperson2@gmail.com", displayName: "Pii Two" },
      ]);
      const cursor = await firstCursor({ limit: "1", searchBy: "email", q: "piiperson" });
      const payload = Buffer.from(cursor.split(".")[0], "base64url").toString();

      expect(payload).not.toMatch(/piiperson|gmail|Pii/);
    });

    it("still requires users@list for a valid cursor", async () => {
      const cursor = await firstCursor();

      await list({ limit: "2", cursor }, memberId).expect(403);
    });
  });

  describe("rate limits", () => {
    it("allows 60 requests of an actor per minute and answers 429 to the 61st", async () => {
      for (let i = 0; i < 60; i++) {
        await list().expect(200);
      }

      const response = await list().expect(429);

      expect(response.body.code).toBe("rate_limited");
    }, 60_000);

    it("allows 120 requests from one IP per minute across actors", async () => {
      const [{ id: adminRoleId }] = await db.query(`SELECT id FROM roles WHERE name = 'admin'`);
      const listers = await seed([{ email: "l1@gmail.com" }, { email: "l2@gmail.com" }]);
      for (const id of listers) {
        await db.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)`, [id, adminRoleId]);
      }
      for (const actor of [adminId, listers[0]]) {
        for (let i = 0; i < 60; i++) {
          await list({}, actor).expect(200);
        }
      }

      const response = await list({}, listers[1]).expect(429);

      expect(response.body.code).toBe("rate_limited");
    }, 60_000);
  });

  describe("audit", () => {
    it("logs the actor and parameter names but no values, emails or cursor", async () => {
      await seed([{ email: "secret.person@gmail.com", displayName: "Secret Person" }]);
      const first = await list({ searchBy: "email", q: "secret", limit: "1" }).expect(200);
      await list({ searchBy: "email", q: "secret", limit: "1", cursor: "broken.cursor" }).expect(400);

      const text = logs().join("\n");
      expect(text).toContain(`User list result=success actorUserId=${adminId}`);
      expect(text).toContain("params=limit,q,searchBy searchBy=email");
      expect(text).toContain("result=invalid_cursor status=400");
      expect(text).not.toMatch(/secret|Secret|broken\.cursor/);
      if (first.body.nextCursor) {
        expect(text).not.toContain(first.body.nextCursor);
      }
    });
  });

  describe("indexes", () => {
    const plan = async (sql: string, params: unknown[]) => {
      const runner = db.createQueryRunner();
      try {
        await runner.startTransaction();
        await runner.query(`SET LOCAL enable_seqscan = off`);
        const rows: { "QUERY PLAN": string }[] = await runner.query(`EXPLAIN ${sql}`, params);
        return rows.map((row) => row["QUERY PLAN"]).join("\n");
      } finally {
        await runner.rollbackTransaction();
        await runner.release();
      }
    };

    it("uses the email prefix index for an escaped LIKE", async () => {
      expect(
        await plan(`SELECT id FROM users WHERE email LIKE $1 ESCAPE '\\'`, ["ali%"]),
      ).toContain("users_list_email_prefix_idx");
    });

    it("uses the name prefix index for the same expression as the query", async () => {
      expect(
        await plan(
          `SELECT id FROM users WHERE display_name IS NOT NULL
             AND lower(normalize(display_name, NFC)) LIKE lower($1) ESCAPE '\\'`,
          ["ali%"],
        ),
      ).toContain("users_list_name_prefix_idx");
    });

    it("uses the composite index for the default keyset range", async () => {
      expect(
        await plan(
          `SELECT id FROM users WHERE created_at < $1::timestamptz
             AND (created_at, id) < ($2::timestamptz, $3::uuid)
           ORDER BY created_at DESC, id DESC LIMIT 21`,
          ["2030-01-01T00:00:00Z", "2029-01-01T00:00:00Z", adminId],
        ),
      ).toContain("users_list_created_id_idx");
    });
  });
});
