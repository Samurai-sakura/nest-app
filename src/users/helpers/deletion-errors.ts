import {
  BadRequestException,
  ConflictException,
  HttpStatus,
} from "@nestjs/common";
import type { DeletionChallengeConsumedReason } from "../entities/deletion-challenge.entity";
import { attemptsExhausted } from "../../identity/confirmation/confirmation-errors";

export function invalidDeletionChallenge() {
  return new BadRequestException({
    statusCode: HttpStatus.BAD_REQUEST,
    code: "invalid_challenge",
    message: "Deletion challenge is invalid",
  });
}

export function deletionChallengeExpired() {
  return new BadRequestException({
    statusCode: HttpStatus.BAD_REQUEST,
    code: "challenge_expired",
    message: "Confirmation code or link has expired, request a new one",
  });
}

export function invalidDeletionCode() {
  return new BadRequestException({
    statusCode: HttpStatus.BAD_REQUEST,
    code: "invalid_code",
    message: "Confirmation code or link is invalid",
  });
}

export function lastDeletionAttemptFailed() {
  return new BadRequestException({
    statusCode: HttpStatus.BAD_REQUEST,
    code: "attempts_exhausted",
    message: "Too many invalid codes, request a new deletion challenge",
  });
}

export function deletionJobExists() {
  return new ConflictException({
    statusCode: HttpStatus.CONFLICT,
    code: "deletion_job_exists",
    message: "User deletion has already been accepted",
  });
}

export function consumedDeletionChallenge(
  reason: DeletionChallengeConsumedReason | null,
) {
  if (reason === "attempts_exhausted") {
    return attemptsExhausted();
  }
  if (reason === "job_exists") {
    return deletionJobExists();
  }
  return invalidDeletionChallenge();
}
