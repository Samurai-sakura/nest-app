import { HttpException } from "@nestjs/common";
import { parseUserListQuery } from "./user-list-query";

function failure(raw: unknown) {
  try {
    parseUserListQuery(raw);
  } catch (error) {
    const http = error as HttpException;
    return {
      status: http.getStatus(),
      body: http.getResponse() as { code: string; message: string | string[] },
    };
  }
  throw new Error("expected a rejection");
}

const messages = (raw: unknown) => {
  const { body } = failure(raw);
  return Array.isArray(body.message) ? body.message.join("\n") : body.message;
};

describe("parseUserListQuery", () => {
  it("applies the defaults to an empty query", () => {
    expect(parseUserListQuery({})).toEqual({
      query: {
        limit: 20,
        searchBy: null,
        q: null,
        status: null,
        sort: "createdAt",
        order: "desc",
      },
      cursor: null,
    });
  });

  it("accepts every documented parameter", () => {
    const parsed = parseUserListQuery({
      cursor: "abc.def",
      limit: "100",
      searchBy: "email",
      q: "alice@",
      status: "deleting",
      sort: "id",
      order: "asc",
    });

    expect(parsed).toEqual({
      query: {
        limit: 100,
        searchBy: "email",
        q: "alice@",
        status: "deleting",
        sort: "id",
        order: "asc",
      },
      cursor: "abc.def",
    });
  });

  describe("whitelist", () => {
    it("rejects an unknown parameter with validation_failed", () => {
      const { status, body } = failure({ page: "2" });

      expect(status).toBe(400);
      expect(body.code).toBe("validation_failed");
      expect(messages({ page: "2" })).toContain("unknown query parameter page");
    });

    it.each(["sort[column]", "password_hash", "offset"])("rejects %s", (name) => {
      expect(failure({ [name]: "x" }).status).toBe(400);
    });

    it("does not echo an unsafe parameter name", () => {
      const text = messages({ "<script>alert(1)</script>": "x" });

      expect(text).toContain("(invalid name)");
      expect(text).not.toContain("script");
    });

    it.each(["limit", "searchBy", "q", "status", "sort", "order", "cursor"])(
      "rejects a repeated %s",
      (name) => {
        expect(messages({ [name]: ["a", "b"] })).toContain(`${name} must be given once`);
      },
    );

    it("rejects a nested object value", () => {
      expect(messages({ status: { $ne: "x" } })).toContain("status must be given once");
    });
  });

  describe("limit", () => {
    it.each([
      ["1", 1],
      ["20", 20],
      ["100", 100],
    ])("accepts %s", (raw, limit) => {
      expect(parseUserListQuery({ limit: raw }).query.limit).toBe(limit);
    });

    it.each(["0", "101", "1000", "-1", "1.5", "020", "", " 5", "ten", "1e2"])(
      "rejects %p instead of clamping",
      (raw) => {
        expect(messages({ limit: raw })).toContain("limit must be an integer from 1 to 100");
      },
    );
  });

  describe("enums", () => {
    it.each(["pending", "active", "blocked", "deleting", "deleted"])("accepts status %s", (status) => {
      expect(parseUserListQuery({ status }).query.status).toBe(status);
    });

    it.each([
      ["status", "removed"],
      ["status", "Active"],
      ["sort", "password_hash"],
      ["sort", "email"],
      ["sort", "updatedAt"],
      ["order", "DESC"],
      ["order", "random"],
      ["searchBy", "status"],
    ])("rejects %s=%s", (name, value) => {
      expect(messages({ [name]: value })).toContain(`${name} must be one of`);
    });
  });

  describe("search", () => {
    it.each([
      [{ searchBy: "email" }],
      [{ q: "alice" }],
    ])("requires searchBy and q together: %p", (raw) => {
      expect(messages(raw)).toContain("searchBy and q must be given together");
    });

    it("rejects an empty q", () => {
      expect(failure({ searchBy: "email", q: "" }).status).toBe(400);
    });

    describe("by id", () => {
      it.each(["3f2b8c1e-7a4d-4e6b-9c0a-1d2e3f4a5b6c", "a", "user_1-x", "x".repeat(128)])(
        "accepts %p as is",
        (q) => {
          expect(parseUserListQuery({ searchBy: "id", q }).query.q).toBe(q);
        },
      );

      it.each(["x".repeat(129), "a b", " a", "a%", "a'b", "ид"])("rejects %p", (q) => {
        expect(messages({ searchBy: "id", q })).toContain("q for searchBy=id");
      });
    });

    describe("by email", () => {
      it("trims and lower-cases the prefix", () => {
        expect(parseUserListQuery({ searchBy: "email", q: "  Alice@GMAIL " }).query.q).toBe(
          "alice@gmail",
        );
      });

      it("keeps % and _ as literal characters for the service to escape", () => {
        expect(parseUserListQuery({ searchBy: "email", q: "a_b%" }).query.q).toBe("a_b%");
      });

      it.each(["ab", "  ab  ", "a b@", "al\u0000ice", "алиса@", "x".repeat(255)])(
        "rejects %p",
        (q) => {
          expect(messages({ searchBy: "email", q })).toContain("q for searchBy=email");
        },
      );
    });

    describe("by displayName", () => {
      it("trims and normalizes to NFC without lower-casing", () => {
        const decomposed = "Ёлка".normalize("NFD");

        const q = parseUserListQuery({ searchBy: "displayName", q: `  ${decomposed} ` }).query.q;

        expect(q).toBe("Ёлка".normalize("NFC"));
      });

      it("counts code points after NFC", () => {
        expect(
          parseUserListQuery({ searchBy: "displayName", q: "Ёл".normalize("NFD") + "к" }).query.q,
        ).toHaveLength(3);
        expect(messages({ searchBy: "displayName", q: "Ё".normalize("NFD") + "л" })).toContain(
          "q for searchBy=displayName",
        );
      });

      it("counts an emoji as one code point", () => {
        expect(parseUserListQuery({ searchBy: "displayName", q: "a😀b" }).query.q).toBe("a😀b");
      });

      it.each(["ab", "   ", "x".repeat(81), "Al\u0007ice", "Al\u0085ice"])("rejects %p", (q) => {
        expect(messages({ searchBy: "displayName", q })).toContain("q for searchBy=displayName");
      });

      it("accepts 80 characters", () => {
        expect(parseUserListQuery({ searchBy: "displayName", q: "я".repeat(80) }).query.q).toHaveLength(80);
      });
    });
  });

  describe("cursor", () => {
    it.each([
      ["empty", ""],
      ["too long", "a".repeat(2049)],
    ])("rejects a %s cursor with invalid_cursor", (_case, cursor) => {
      const { status, body } = failure({ cursor });

      expect(status).toBe(400);
      expect(body.code).toBe("invalid_cursor");
    });

    it("reports parameter errors before cursor errors", () => {
      expect(failure({ cursor: "", limit: "0" }).body.code).toBe("validation_failed");
    });
  });

  it("collects every error at once", () => {
    const text = messages({ limit: "0", sort: "email", extra: "1" });

    expect(text).toContain("limit");
    expect(text).toContain("sort");
    expect(text).toContain("unknown query parameter extra");
  });

  it("never puts parameter values into messages", () => {
    const text = messages({
      searchBy: "email",
      q: "secret person@x",
      status: "secret-status",
      limit: "secret-limit",
    });

    expect(text).not.toContain("secret");
    expect(text).not.toContain("person");
  });
});
