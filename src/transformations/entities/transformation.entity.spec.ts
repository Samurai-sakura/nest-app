import { bigintToNumber } from "./transformation.entity";

describe("bigintToNumber", () => {
  it("converts bigint string from database to number", () => {
    expect(bigintToNumber.from("1048576")).toBe(1048576);
  });

  it("keeps null from database", () => {
    expect(bigintToNumber.from(null)).toBeNull();
  });

  it("passes number to database unchanged", () => {
    expect(bigintToNumber.to(42)).toBe(42);
    expect(bigintToNumber.to(null)).toBeNull();
  });
});
