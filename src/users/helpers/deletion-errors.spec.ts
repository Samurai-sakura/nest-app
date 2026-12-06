import { HttpStatus } from "@nestjs/common";
import { consumedDeletionChallenge } from "./deletion-errors";

function described(error: ReturnType<typeof consumedDeletionChallenge>) {
  return {
    status: error.getStatus(),
    code: (error.getResponse() as { code: string }).code,
  };
}

describe("consumedDeletionChallenge", () => {
  it.each([
    ["attempts_exhausted", HttpStatus.TOO_MANY_REQUESTS, "attempts_exhausted"],
    ["job_exists", HttpStatus.CONFLICT, "deletion_job_exists"],
    ["confirmed", HttpStatus.BAD_REQUEST, "invalid_challenge"],
    ["replaced", HttpStatus.BAD_REQUEST, "invalid_challenge"],
    ["user_inactive", HttpStatus.BAD_REQUEST, "invalid_challenge"],
    [null, HttpStatus.BAD_REQUEST, "invalid_challenge"],
  ] as const)("maps %p to %p %s", (reason, status, code) => {
    expect(described(consumedDeletionChallenge(reason))).toEqual({ status, code });
  });
});
