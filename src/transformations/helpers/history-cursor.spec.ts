import { decodeHistoryCursor, encodeHistoryCursor } from "./history-cursor";

const position = {
  createdAt: new Date("2026-12-22T10:15:30.123Z"),
  id: "0b6c3c1e-8f3a-4c55-9a7e-2f1d4b9e7a10",
};

function raw(payload: unknown) {
  return Buffer.from(JSON.stringify(payload)).toString("base64url");
}

describe("history cursor", () => {
  it("round-trips a position", () => {
    expect(decodeHistoryCursor(encodeHistoryCursor(position))).toEqual(position);
  });

  it("produces an opaque url-safe string", () => {
    expect(encodeHistoryCursor(position)).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("normalizes the id to lower case", () => {
    const cursor = raw({ c: "2026-12-22T10:15:30.123Z", i: position.id.toUpperCase() });

    expect(decodeHistoryCursor(cursor)?.id).toBe(position.id);
  });

  it.each([
    ["empty string", ""],
    ["non-base64url characters", "abc+/="],
    ["too long", "a".repeat(257)],
    ["not json", Buffer.from("not json").toString("base64url")],
    ["json array", raw([1, 2])],
    ["json null", raw(null)],
    ["missing id", raw({ c: "2026-12-22T10:15:30.123Z" })],
    ["missing timestamp", raw({ i: position.id })],
    ["extra field", raw({ c: "2026-12-22T10:15:30.123Z", i: position.id, u: "other" })],
    ["id that is not a uuid", raw({ c: "2026-12-22T10:15:30.123Z", i: "1 OR 1=1" })],
    ["timestamp without milliseconds", raw({ c: "2026-12-22T10:15:30Z", i: position.id })],
    ["timestamp with offset", raw({ c: "2026-12-22T10:15:30.123+03:00", i: position.id })],
    ["impossible date", raw({ c: "2026-02-30T10:15:30.123Z", i: position.id })],
    ["numeric timestamp", raw({ c: 1798000000000, i: position.id })],
  ])("rejects %s", (_, cursor) => {
    expect(decodeHistoryCursor(cursor)).toBeNull();
  });
});
