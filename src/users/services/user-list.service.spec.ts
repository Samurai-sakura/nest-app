import { HttpException, Logger } from "@nestjs/common";
import { QueryFailedError } from "typeorm";

jest.mock("@nestjs/config", () => ({ ConfigService: class {} }));
jest.mock("@nestjs/typeorm", () => ({
  InjectRepository: () => () => undefined,
  InjectDataSource: () => () => undefined,
}));

import { USER_LIST_SLOW_QUERY_MS, UserListService } from "./user-list.service";
import {
  cursorWindow,
  decodeUserListCursor,
  encodeUserListCursor,
  parseCursorKeyRing,
} from "../helpers/user-list-cursor";
import { parseUserListQuery } from "../helpers/user-list-query";

const KEYS = `k1:${"a".repeat(32)},k0:${"b".repeat(32)}`;
const SNAPSHOT = "2026-12-10T10:00:00.123456Z";
const BASE_URL = "https://api.example.com";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function row(n: number, overrides: Record<string, unknown> = {}) {
  return {
    id: id(n),
    email: `user${n}@gmail.com`,
    display_name: `User ${n}`,
    photo_key: `photos/${n}.webp`,
    status: "active",
    created_at: new Date(`2026-12-0${(n % 9) + 1}T00:00:00.000Z`),
    created_at_text: `2026-12-0${(n % 9) + 1}T00:00:00.00000${n % 10}Z`,
    updated_at: new Date("2026-12-09T00:00:00.000Z"),
    ...overrides,
  };
}

async function errorOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error as HttpException;
  }
  throw new Error("expected a rejection");
}

const codeOf = (error: HttpException) => (error.getResponse() as { code: string }).code;

describe("UserListService", () => {
  let env: Record<string, string | undefined>;
  let rows: ReturnType<typeof row>[];
  let manager: { query: jest.Mock };
  let dataSource: { transaction: jest.Mock };
  let service: UserListService;
  let error: jest.SpyInstance;
  let warn: jest.SpyInstance;

  const ring = () => {
    const result = parseCursorKeyRing(env.USER_LIST_CURSOR_HMAC_KEYS, env.USER_LIST_CURSOR_ACTIVE_KEY_ID);
    if (!result.ok) throw new Error(result.reason);
    return result.ring;
  };
  const list = (raw: Record<string, unknown> = {}) => service.list(parseUserListQuery(raw));
  const listQuery = () => {
    const call = manager.query.mock.calls.find(([sql]) => String(sql).includes(`FROM "users"`));
    return { sql: String(call![0]).replace(/\s+/g, " "), params: call![1] as unknown[] };
  };

  beforeAll(() => {
    jest.spyOn(Logger.prototype, "log").mockImplementation();
    warn = jest.spyOn(Logger.prototype, "warn").mockImplementation();
    error = jest.spyOn(Logger.prototype, "error").mockImplementation();
  });

  afterAll(() => jest.restoreAllMocks());

  beforeEach(() => {
    jest.clearAllMocks();
    env = {
      USER_LIST_CURSOR_HMAC_KEYS: KEYS,
      USER_LIST_CURSOR_ACTIVE_KEY_ID: "k1",
      PUBLIC_API_BASE_URL: BASE_URL,
    };
    rows = [];
    manager = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes("statement_timeout")) return [];
        if (sql.includes(`AS "now"`)) return [{ now: SNAPSHOT }];
        return rows;
      }),
    };
    dataSource = { transaction: jest.fn((work) => work(manager)) };
    const config = {
      get: (key: string) => env[key],
      getOrThrow: (key: string) => {
        if (env[key] === undefined) throw new Error(`missing ${key}`);
        return env[key];
      },
    };
    service = new UserListService(dataSource as any, config as any);
  });

  describe("first page", () => {
    it("returns safe profiles and no cursor when everything fits", async () => {
      rows = [row(1, { status: "deleting" }), row(2, { photo_key: null })];

      const result = await list();

      expect(result.nextCursor).toBeNull();
      expect(result.items).toEqual([
        {
          id: id(1),
          email: "user1@gmail.com",
          displayName: "User 1",
          photoUrl: null,
          status: "deleting",
          createdAt: rows[0].created_at,
          updatedAt: rows[0].updated_at,
        },
        expect.objectContaining({ id: id(2), photoUrl: null }),
      ]);
      for (const item of result.items) {
        expect(Object.keys(item).sort()).toEqual(
          ["createdAt", "displayName", "email", "id", "photoUrl", "status", "updatedAt"],
        );
      }
    });

    it("builds a photoUrl from the row without touching storage", async () => {
      rows = [row(3)];

      const [item] = (await list()).items;

      expect(item.photoUrl).toBe(`${BASE_URL}/users/${id(3)}/photo`);
    });

    it("returns an empty page with a null cursor", async () => {
      expect(await list()).toEqual({ items: [], nextCursor: null });
    });

    it("sets a 2 second statement timeout inside the transaction before reading", async () => {
      await list();

      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(manager.query.mock.calls[0][0]).toBe("SET LOCAL statement_timeout = 2000");
    });

    it("takes snapshotAt from the database clock in UTC with microseconds", async () => {
      await list();

      expect(manager.query.mock.calls[1][0]).toContain("now() AT TIME ZONE 'UTC'");
      expect(manager.query.mock.calls[1][0]).toContain("US");
      const { sql, params } = listQuery();
      expect(sql).toContain(`"created_at" < $1::timestamptz`);
      expect(params[0]).toBe(SNAPSHOT);
    });

    it("selects only the profile columns", async () => {
      await list();

      const { sql } = listQuery();
      expect(sql).toMatch(/SELECT "id", "email", "display_name", "photo_key", "status", "created_at", "updated_at",/);
      expect(sql).not.toContain("password_hash");
      expect(sql).not.toContain("*");
      expect(sql).not.toMatch(/OFFSET|count\(/i);
    });

    it("asks for limit + 1 rows", async () => {
      await list({ limit: "5" });

      const { sql, params } = listQuery();
      expect(sql).toMatch(/LIMIT \$\d+\s*$/);
      expect(params.at(-1)).toBe(6);
    });
  });

  describe("ordering", () => {
    it.each([
      [{}, `ORDER BY "created_at" DESC, "id" DESC`],
      [{ order: "asc" }, `ORDER BY "created_at" ASC, "id" ASC`],
      [{ sort: "id" }, `ORDER BY "id" DESC, "created_at" DESC`],
      [{ sort: "id", order: "asc" }, `ORDER BY "id" ASC, "created_at" ASC`],
    ])("orders %p as %s", async (raw, orderBy) => {
      await list(raw);

      expect(listQuery().sql).toContain(orderBy);
    });
  });

  describe("next page", () => {
    it("issues a cursor from the last returned row, not the extra one", async () => {
      rows = [row(1), row(2), row(3)];

      const result = await list({ limit: "2" });

      expect(result.items.map((item) => item.id)).toEqual([id(1), id(2)]);
      const payload = decodeUserListCursor(ring(), result.nextCursor!, parseUserListQuery({ limit: "2" }).query);
      expect(payload).toMatchObject({
        snapshotAt: SNAPSHOT,
        lastSortValue: rows[1].created_at_text,
        lastTieBreaker: id(2),
        sort: "createdAt",
        order: "desc",
      });
    });

    it("puts the id first in the cursor tuple for sort by id", async () => {
      rows = [row(1), row(2)];

      const result = await list({ limit: "1", sort: "id" });

      const payload = decodeUserListCursor(
        ring(),
        result.nextCursor!,
        parseUserListQuery({ limit: "1", sort: "id" }).query,
      );
      expect(payload.lastSortValue).toBe(id(1));
      expect(payload.lastTieBreaker).toBe(rows[0].created_at_text);
    });

    it.each([
      [{}, `("created_at", "id") < ($2::timestamptz, $3::uuid)`],
      [{ order: "asc" }, `("created_at", "id") > ($2::timestamptz, $3::uuid)`],
      [{ sort: "id" }, `("id", "created_at") < ($2::uuid, $3::timestamptz)`],
      [{ sort: "id", order: "asc" }, `("id", "created_at") > ($2::uuid, $3::timestamptz)`],
    ])("continues %p after the last tuple with %s", async (raw, predicate) => {
      const query = parseUserListQuery(raw).query;
      const sortById = query.sort === "id";
      const cursor = encodeUserListCursor(ring(), query, {
        snapshotAt: SNAPSHOT,
        lastSortValue: sortById ? id(7) : "2026-12-05T00:00:00.000007Z",
        lastTieBreaker: sortById ? "2026-12-05T00:00:00.000007Z" : id(7),
        ...cursorWindow(new Date()),
      });

      await list({ ...raw, cursor });

      const { sql, params } = listQuery();
      expect(sql).toContain(predicate);
      expect(params.slice(0, 3)).toEqual(
        sortById
          ? [SNAPSHOT, id(7), "2026-12-05T00:00:00.000007Z"]
          : [SNAPSHOT, "2026-12-05T00:00:00.000007Z", id(7)],
      );
    });

    it("keeps the snapshot and the original window and does not read the clock again", async () => {
      const query = parseUserListQuery({ limit: "1" }).query;
      const window = cursorWindow(new Date(Date.now() - 60_000));
      const cursor = encodeUserListCursor(ring(), query, {
        snapshotAt: "2026-12-01T00:00:00.000001Z",
        lastSortValue: "2026-11-30T00:00:00.000000Z",
        lastTieBreaker: id(9),
        ...window,
      });
      rows = [row(1), row(2)];

      const result = await list({ limit: "1", cursor });

      expect(manager.query.mock.calls.some(([sql]) => String(sql).includes(`AS "now"`))).toBe(false);
      expect(listQuery().params[0]).toBe("2026-12-01T00:00:00.000001Z");
      const next = decodeUserListCursor(ring(), result.nextCursor!, query);
      expect(next).toMatchObject({ snapshotAt: "2026-12-01T00:00:00.000001Z", ...window });
    });

    it("rejects an invalid cursor before touching the database", async () => {
      const failure = await errorOf(list({ cursor: "abc.def" }));

      expect(failure.getStatus()).toBe(400);
      expect(codeOf(failure)).toBe("invalid_cursor");
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it("rejects a cursor reused with another filter", async () => {
      const cursor = encodeUserListCursor(ring(), parseUserListQuery({}).query, {
        snapshotAt: SNAPSHOT,
        lastSortValue: "2026-12-05T00:00:00.000007Z",
        lastTieBreaker: id(7),
        ...cursorWindow(new Date()),
      });

      expect(codeOf(await errorOf(list({ cursor, status: "active" })))).toBe("invalid_cursor");
    });

    it("rejects a signed cursor whose id is not a uuid", async () => {
      const query = parseUserListQuery({}).query;
      const cursor = encodeUserListCursor(ring(), query, {
        snapshotAt: SNAPSHOT,
        lastSortValue: "2026-12-05T00:00:00.000007Z",
        lastTieBreaker: "not_a_uuid",
        ...cursorWindow(new Date()),
      });

      expect(codeOf(await errorOf(list({ cursor })))).toBe("invalid_cursor");
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });
  });

  describe("filters and search", () => {
    it("filters by status as a parameter", async () => {
      await list({ status: "blocked" });

      const { sql, params } = listQuery();
      expect(sql).toContain(`"status" = $2`);
      expect(params[1]).toBe("blocked");
    });

    it("searches an exact uuid", async () => {
      await list({ searchBy: "id", q: id(4) });

      const { sql, params } = listQuery();
      expect(sql).toContain(`"id" = $2::uuid`);
      expect(params[1]).toBe(id(4));
    });

    it("returns an empty page for an id that cannot be a uuid without querying", async () => {
      expect(await list({ searchBy: "id", q: "user_42" })).toEqual({ items: [], nextCursor: null });
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it("searches an email prefix with wildcards escaped", async () => {
      await list({ searchBy: "email", q: "a_b%c\\d" });

      const { sql, params } = listQuery();
      expect(sql).toContain(`"email" LIKE $2 ESCAPE '\\'`);
      expect(params[1]).toBe("a\\_b\\%c\\\\d%");
    });

    it("searches a display name prefix with the same expression as the index", async () => {
      await list({ searchBy: "displayName", q: "Ali%" });

      const { sql, params } = listQuery();
      expect(sql).toContain(`"display_name" IS NOT NULL`);
      expect(sql).toContain(`lower(normalize("display_name", NFC)) LIKE lower($2) ESCAPE '\\'`);
      expect(params[1]).toBe("Ali\\%%");
    });

    it("never puts the search value into the SQL text", async () => {
      await list({ searchBy: "email", q: "x';DROP/**/TABLE/**/users;--" });

      const { sql, params } = listQuery();
      expect(sql).not.toContain("DROP");
      expect(params[1]).toBe("x';drop/**/table/**/users;--%");
    });
  });

  describe("slow query", () => {
    const slowRead = (durationMs: number) => {
      const clock = jest.spyOn(Date, "now");
      manager.query.mockImplementation(async (sql: string) => {
        if (sql.includes("statement_timeout")) return [];
        if (sql.includes(`AS "now"`)) return [{ now: SNAPSHOT }];
        clock.mockReturnValue(1_000_000 + durationMs);
        return rows;
      });
      clock.mockReturnValue(1_000_000);
      return clock;
    };
    const slowLines = () =>
      warn.mock.calls.map(([m]) => String(m)).filter((m) => m.startsWith("User list query slow"));

    it("does not warn when the page is read under the threshold", async () => {
      const clock = slowRead(USER_LIST_SLOW_QUERY_MS - 1);

      await list();
      clock.mockRestore();

      expect(slowLines()).toEqual([]);
    });

    it("warns with the duration and the query shape when the read reaches the threshold", async () => {
      rows = [row(1), row(2)];
      const clock = slowRead(USER_LIST_SLOW_QUERY_MS);

      await list({ searchBy: "email", q: "user1@", status: "active", limit: "1" });
      clock.mockRestore();

      expect(slowLines()).toEqual([
        `User list query slow durationMs=${USER_LIST_SLOW_QUERY_MS} thresholdMs=${USER_LIST_SLOW_QUERY_MS} ` +
          "searchBy=email status=present sort=createdAt order=desc limit=1 page=first",
      ]);
    });

    it("marks a slow next page and does not log the search value, status or cursor", async () => {
      rows = [row(1), row(2)];
      const first = await list({ searchBy: "displayName", q: "Zoryana", status: "blocked", limit: "1" });
      const clock = slowRead(USER_LIST_SLOW_QUERY_MS + 700);

      await list({ searchBy: "displayName", q: "Zoryana", status: "blocked", limit: "1", cursor: first.nextCursor });
      clock.mockRestore();

      const [line] = slowLines();
      expect(line).toContain("page=next");
      expect(line).toContain(`durationMs=${USER_LIST_SLOW_QUERY_MS + 700}`);
      expect(line).not.toContain("Zoryana");
      expect(line).not.toContain("blocked");
      expect(line).not.toContain(first.nextCursor!);
    });
  });

  describe("failures", () => {
    it("answers 503 when the query hits the timeout", async () => {
      dataSource.transaction.mockRejectedValueOnce(
        new QueryFailedError("SELECT", [], Object.assign(new Error("canceling statement"), { code: "57014" })),
      );

      const failure = await errorOf(list());

      expect(failure.getStatus()).toBe(503);
      expect(codeOf(failure)).toBe("users_unavailable");
      expect(error.mock.calls.map(([m]) => m)).toContain("User list query timed out");
    });

    it("answers 503 when the database is unreachable", async () => {
      dataSource.transaction.mockRejectedValueOnce(
        Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
      );

      expect((await errorOf(list())).getStatus()).toBe(503);
    });

    it.each([
      ["missing", { USER_LIST_CURSOR_HMAC_KEYS: undefined }],
      ["with an unknown active kid", { USER_LIST_CURSOR_ACTIVE_KEY_ID: "k9" }],
    ])("answers 503 when cursor keys are %s, before the database", async (_case, change) => {
      Object.assign(env, change);

      const failure = await errorOf(list());

      expect(failure.getStatus()).toBe(503);
      expect(codeOf(failure)).toBe("user_list_unavailable");
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it("does not log the query, cursor or rows", async () => {
      rows = [row(1)];
      dataSource.transaction.mockRejectedValueOnce(
        new QueryFailedError("SELECT", [], Object.assign(new Error("user1@gmail.com"), { code: "XX000" })),
      );

      await errorOf(list({ searchBy: "email", q: "user1@" }));

      const text = error.mock.calls.map(([m]) => String(m)).join("\n");
      expect(text).toContain("errorCode=XX000");
      expect(text).not.toContain("user1");
    });
  });
});
