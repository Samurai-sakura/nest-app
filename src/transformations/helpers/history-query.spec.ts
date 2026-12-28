import { BadRequestException } from "@nestjs/common";
import { invalidHistoryCursor, parseHistoryQuery } from "./history-query";

function errorsOf(raw: unknown) {
  try {
    parseHistoryQuery(raw);
  } catch (error) {
    expect(error).toBeInstanceOf(BadRequestException);
    const body = (error as BadRequestException).getResponse() as { code: string; message: string[] };
    expect(body.code).toBe("validation_failed");
    return body.message;
  }
  throw new Error("expected validation error");
}

describe("parseHistoryQuery", () => {
  it("uses limit 20 and no cursor by default", () => {
    expect(parseHistoryQuery({})).toEqual({ limit: 20 });
    expect(parseHistoryQuery(undefined)).toEqual({ limit: 20 });
  });

  it("accepts limit and cursor", () => {
    expect(parseHistoryQuery({ limit: "100", cursor: "abc" })).toEqual({ limit: 100, cursor: "abc" });
    expect(parseHistoryQuery({ limit: "1" })).toEqual({ limit: 1 });
  });

  it.each(["0", "101", "-1", "1.5", "01", "abc", "", "1000"])("rejects limit %p", (limit) => {
    expect(errorsOf({ limit })).toEqual(["limit must be an integer from 1 to 100"]);
  });

  it("rejects repeated parameters", () => {
    expect(errorsOf({ limit: ["1", "2"], cursor: ["a", "b"] })).toEqual([
      "limit must be given once",
      "cursor must be given once",
    ]);
  });

  it("rejects unknown parameters without echoing unsafe names", () => {
    expect(errorsOf({ userId: "x", "<script>": "1" })).toEqual([
      "unknown query parameter userId",
      "unknown query parameter (invalid name)",
    ]);
  });

  it("builds the invalid cursor error", () => {
    expect(invalidHistoryCursor().getResponse()).toEqual({
      statusCode: 400,
      code: "invalid_cursor",
      message: expect.any(String),
    });
  });
});
