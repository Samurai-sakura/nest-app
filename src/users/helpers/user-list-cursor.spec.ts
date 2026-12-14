import { createHmac } from "crypto";
import {
  CursorKeyRing,
  CursorPosition,
  NormalizedUserListQuery,
  USER_LIST_CURSOR_TTL_MS,
  cursorWindow,
  decodeUserListCursor,
  encodeUserListCursor,
  parseCursorKeyRing,
  userListQueryTag,
} from "./user-list-cursor";

const KEY_A = "a".repeat(32) + "-cursor-key-one";
const KEY_B = "b".repeat(32) + "-cursor-key-two";
const ID = "3f2b8c1e-7a4d-4e6b-9c0a-1d2e3f4a5b6c";
const NOW = new Date("2026-12-10T10:00:00.000Z");

const ring = (activeKid = "k1"): CursorKeyRing => {
  const result = parseCursorKeyRing(`k1:${KEY_A},k2:${KEY_B}`, activeKid);
  if (!result.ok) throw new Error(result.reason);
  return result.ring;
};

const query = (overrides: Partial<NormalizedUserListQuery> = {}): NormalizedUserListQuery => ({
  limit: 20,
  searchBy: null,
  q: null,
  status: null,
  sort: "createdAt",
  order: "desc",
  ...overrides,
});

const position = (overrides: Partial<CursorPosition> = {}): CursorPosition => ({
  snapshotAt: "2026-12-10T09:59:59.123456Z",
  lastSortValue: "2026-12-10T09:00:00.000001Z",
  lastTieBreaker: ID,
  ...cursorWindow(NOW),
  ...overrides,
});

function decodeBody(cursor: string) {
  return JSON.parse(Buffer.from(cursor.split(".")[0], "base64url").toString("utf8"));
}

function forge(payload: Record<string, unknown>, key = KEY_A) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = createHmac("sha256", key)
    .update(`users-list-cursor\n${body}`)
    .digest("base64url");
  return `${body}.${signature}`;
}

function expectInvalid(action: () => unknown) {
  try {
    action();
  } catch (error) {
    expect((error as { getStatus(): number }).getStatus()).toBe(400);
    expect((error as { getResponse(): { code: string } }).getResponse().code).toBe("invalid_cursor");
    return;
  }
  throw new Error("expected invalid_cursor");
}

describe("parseCursorKeyRing", () => {
  it("parses a ring with an active kid", () => {
    const result = parseCursorKeyRing(` k1:${KEY_A} , k2:${KEY_B} `, "k2");

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.ring.activeKid).toBe("k2");
      expect([...result.ring.keys.keys()]).toEqual(["k1", "k2"]);
    }
  });

  it("keeps a colon inside the secret", () => {
    const secret = `${"c".repeat(32)}:tail`;
    const result = parseCursorKeyRing(`k1:${secret}`, "k1");

    expect(result.ok && result.ring.keys.get("k1")).toBe(secret);
  });

  it.each([
    ["no keys", undefined, "k1", "missing"],
    ["blank keys", "  ", "k1", "missing"],
    ["no active kid", `k1:${KEY_A}`, undefined, "missing"],
    ["an entry without a kid", `:${KEY_A}`, "k1", "malformed"],
    ["an entry without a colon", KEY_A, "k1", "malformed"],
    ["a kid with spaces", `k 1:${KEY_A}`, "k 1", "malformed"],
    ["a duplicate kid", `k1:${KEY_A},k1:${KEY_B}`, "k1", "duplicate_kid"],
    ["a short key", `k1:${KEY_A},k2:short`, "k1", "short_key"],
    ["an unknown active kid", `k1:${KEY_A}`, "k9", "unknown_active_kid"],
  ])("rejects %s", (_case, keys, active, reason) => {
    expect(parseCursorKeyRing(keys, active)).toEqual({ ok: false, reason });
  });
});

describe("user list cursor", () => {
  it("round-trips a cursor bound to the same query", () => {
    const cursor = encodeUserListCursor(ring(), query(), position());

    const payload = decodeUserListCursor(ring(), cursor, query(), NOW);

    expect(payload).toMatchObject({
      v: 1,
      kid: "k1",
      sort: "createdAt",
      order: "desc",
      ...position(),
    });
  });

  it("serializes the payload in the canonical order without PII", () => {
    const cursor = encodeUserListCursor(
      ring(),
      query({ searchBy: "email", q: "alice@" }),
      position(),
    );

    const body = decodeBody(cursor);
    expect(Object.keys(body)).toEqual([
      "v",
      "kid",
      "sort",
      "order",
      "snapshotAt",
      "lastSortValue",
      "lastTieBreaker",
      "queryTag",
      "issuedAt",
      "expiresAt",
    ]);
    expect(cursor).not.toContain("alice");
    expect(JSON.stringify(body)).not.toContain("alice");
  });

  it("keeps microseconds of the boundary and the last value", () => {
    const cursor = encodeUserListCursor(ring(), query(), position());

    const payload = decodeUserListCursor(ring(), cursor, query(), NOW);
    expect(payload.snapshotAt).toBe("2026-12-10T09:59:59.123456Z");
    expect(payload.lastSortValue).toBe("2026-12-10T09:00:00.000001Z");
  });

  it("swaps the tuple for sort by id", () => {
    const byId = query({ sort: "id", order: "asc" });
    const cursor = encodeUserListCursor(
      ring(),
      byId,
      position({ lastSortValue: ID, lastTieBreaker: "2026-12-10T09:00:00Z" }),
    );

    expect(decodeUserListCursor(ring(), cursor, byId, NOW).lastSortValue).toBe(ID);
  });

  describe("key rotation", () => {
    it("verifies a cursor signed by a previous key that is still in the ring", () => {
      const cursor = encodeUserListCursor(ring("k1"), query(), position());

      expect(decodeUserListCursor(ring("k2"), cursor, query(), NOW).kid).toBe("k1");
    });

    it("signs new cursors with the active key", () => {
      expect(decodeBody(encodeUserListCursor(ring("k2"), query(), position())).kid).toBe("k2");
    });

    it("rejects a cursor whose kid has been removed from the ring", () => {
      const cursor = encodeUserListCursor(ring("k1"), query(), position());
      const rotated = parseCursorKeyRing(`k2:${KEY_B}`, "k2");
      if (!rotated.ok) throw new Error("ring");

      expectInvalid(() => decodeUserListCursor(rotated.ring, cursor, query(), NOW));
    });

    it("does not try other keys for a cursor signed by a different key than its kid", () => {
      const valid = encodeUserListCursor(ring("k2"), query(), position());
      const body = decodeBody(valid);
      const relabeled = forge({ ...body, kid: "k1" }, KEY_B);

      expectInvalid(() => decodeUserListCursor(ring(), relabeled, query(), NOW));
    });
  });

  describe("integrity", () => {
    it("rejects a payload changed after signing", () => {
      const cursor = encodeUserListCursor(ring(), query(), position());
      const [, signature] = cursor.split(".");
      const body = { ...decodeBody(cursor), lastTieBreaker: "00000000-0000-4000-8000-000000000000" };
      const tampered = `${Buffer.from(JSON.stringify(body)).toString("base64url")}.${signature}`;

      expectInvalid(() => decodeUserListCursor(ring(), tampered, query(), NOW));
    });

    it("rejects a changed signature", () => {
      const cursor = encodeUserListCursor(ring(), query(), position());
      const last = cursor.at(-1) === "A" ? "B" : "A";

      expectInvalid(() => decodeUserListCursor(ring(), cursor.slice(0, -1) + last, query(), NOW));
    });

    it("rejects a cursor signed with a key outside the ring", () => {
      const body = decodeBody(encodeUserListCursor(ring(), query(), position()));

      expectInvalid(() =>
        decodeUserListCursor(ring(), forge(body, "z".repeat(40)), query(), NOW),
      );
    });

    it.each([
      ["empty", ""],
      ["without a signature", "abc"],
      ["with three parts", "a.b.c"],
      ["not base64url", "a+b.c/d"],
      ["not JSON", `${Buffer.from("nope").toString("base64url")}.sig`],
      ["a JSON array", `${Buffer.from("[1]").toString("base64url")}.sig`],
    ])("rejects a cursor that is %s", (_case, cursor) => {
      expectInvalid(() => decodeUserListCursor(ring(), cursor, query(), NOW));
    });
  });

  describe("binding to the query", () => {
    it.each<[string, Partial<NormalizedUserListQuery>]>([
      ["limit", { limit: 21 }],
      ["searchBy", { searchBy: "email", q: "alice@" }],
      ["q", { searchBy: "email", q: "alice@" }],
      ["status", { status: "active" }],
      ["sort", { sort: "id" }],
      ["order", { order: "asc" }],
    ])("rejects a cursor reused with another %s", (_case, change) => {
      const cursor = encodeUserListCursor(ring(), query(), position());

      expectInvalid(() => decodeUserListCursor(ring(), cursor, query(change), NOW));
    });

    it("rejects a cursor reused with another search value", () => {
      const first = query({ searchBy: "email", q: "alice@" });
      const cursor = encodeUserListCursor(ring(), first, position());

      expectInvalid(() =>
        decodeUserListCursor(ring(), cursor, { ...first, q: "bob@g" }, NOW),
      );
    });

    it("uses a keyed tag that differs between keys and does not contain the query", () => {
      const searched = query({ searchBy: "email", q: "alice@gmail.com" });

      const tagA = userListQueryTag(KEY_A, searched);
      expect(tagA).not.toBe(userListQueryTag(KEY_B, searched));
      expect(tagA).not.toContain("alice");
      expect(tagA).not.toBe(userListQueryTag(KEY_A, query()));
    });
  });

  describe("lifetime", () => {
    it("is valid until expiresAt and invalid at it", () => {
      const cursor = encodeUserListCursor(ring(), query(), position());
      const expires = new Date(NOW.getTime() + USER_LIST_CURSOR_TTL_MS);

      expect(() =>
        decodeUserListCursor(ring(), cursor, query(), new Date(expires.getTime() - 1)),
      ).not.toThrow();
      expectInvalid(() => decodeUserListCursor(ring(), cursor, query(), expires));
    });

    it("rejects a cursor issued in the future beyond the clock skew", () => {
      const future = new Date(NOW.getTime() + 31_000);
      const cursor = encodeUserListCursor(ring(), query(), position(cursorWindow(future)));

      expectInvalid(() => decodeUserListCursor(ring(), cursor, query(), NOW));
    });

    it("accepts an issuedAt within the clock skew", () => {
      const ahead = new Date(NOW.getTime() + 29_000);
      const cursor = encodeUserListCursor(ring(), query(), position(cursorWindow(ahead)));

      expect(() => decodeUserListCursor(ring(), cursor, query(), NOW)).not.toThrow();
    });

    it("rejects a window that is not exactly 15 minutes", () => {
      const body = decodeBody(encodeUserListCursor(ring(), query(), position()));
      const longer = new Date(Date.parse(body.expiresAt) + 60_000).toISOString();

      expectInvalid(() =>
        decodeUserListCursor(ring(), forge({ ...body, expiresAt: longer }), query(), NOW),
      );
    });
  });

  describe("payload fields after a valid signature", () => {
    const signedWith = (change: Record<string, unknown>) => {
      const body = decodeBody(encodeUserListCursor(ring(), query(), position()));
      return forge({ ...body, ...change });
    };

    it.each<[string, Record<string, unknown>]>([
      ["an unknown version", { v: 2 }],
      ["a string version", { v: "1" }],
      ["an unknown sort", { sort: "password_hash" }],
      ["an unknown order", { order: "sideways" }],
      ["a non-timestamp snapshot", { snapshotAt: "yesterday" }],
      ["a snapshot without a zone", { snapshotAt: "2026-12-10T09:00:00" }],
      ["a last value that is not a timestamp", { lastSortValue: ID }],
      ["a tie breaker with SQL", { lastTieBreaker: "x' OR '1'='1" }],
      ["a numeric tie breaker", { lastTieBreaker: 42 }],
    ])("rejects %s", (_case, change) => {
      expectInvalid(() => decodeUserListCursor(ring(), signedWith(change), query(), NOW));
    });

    it("rejects an extra field", () => {
      const body = decodeBody(encodeUserListCursor(ring(), query(), position()));

      expectInvalid(() =>
        decodeUserListCursor(ring(), forge({ ...body, email: "alice@gmail.com" }), query(), NOW),
      );
    });

    it("rejects a missing field", () => {
      const { queryTag: _omitted, ...body } = decodeBody(
        encodeUserListCursor(ring(), query(), position()),
      );

      expectInvalid(() => decodeUserListCursor(ring(), forge(body), query(), NOW));
    });
  });
});
