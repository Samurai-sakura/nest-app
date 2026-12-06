import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpStatus,
  NotFoundException,
  ServiceUnavailableException,
  UnsupportedMediaTypeException,
} from "@nestjs/common";
import { QueryFailedError } from "typeorm";

const DELETION_JOB_KEY_CONSTRAINTS = ["pk_deletion_jobs", "uq_deletion_jobs_user"];

export function usersUnavailable() {
  return new ServiceUnavailableException({
    statusCode: HttpStatus.SERVICE_UNAVAILABLE,
    code: "users_unavailable",
    message: "User data is temporarily unavailable",
  });
}

export function userNotFound() {
  return new NotFoundException({
    statusCode: HttpStatus.NOT_FOUND,
    code: "user_not_found",
    message: "User not found",
  });
}

export function userStateConflict() {
  return new ConflictException({
    statusCode: HttpStatus.CONFLICT,
    code: "user_state_conflict",
    message: "User cannot be changed in its current state",
  });
}

export function photoUnavailable() {
  return new ServiceUnavailableException({
    statusCode: HttpStatus.SERVICE_UNAVAILABLE,
    code: "photo_unavailable",
    message: "Photo is temporarily unavailable",
  });
}

export function photoNotFound() {
  return new NotFoundException({
    statusCode: HttpStatus.NOT_FOUND,
    code: "photo_not_found",
    message: "Photo not found",
  });
}

export function emptyUpdate() {
  return new BadRequestException({
    statusCode: HttpStatus.BAD_REQUEST,
    code: "empty_update",
    message: "At least one field is required",
  });
}

export function emailTaken() {
  return new ConflictException({
    statusCode: HttpStatus.CONFLICT,
    code: "email_taken",
    message: "Email is already in use",
  });
}

export function unsupportedPhotoType() {
  return new UnsupportedMediaTypeException({
    statusCode: HttpStatus.UNSUPPORTED_MEDIA_TYPE,
    code: "unsupported_media_type",
    message: "Only JPEG, PNG and WebP images are accepted",
  });
}

export function invalidPhoto() {
  return new BadRequestException({
    statusCode: HttpStatus.BAD_REQUEST,
    code: "invalid_photo",
    message: "Image is corrupted, animated, has unsupported dimensions or is too large",
  });
}

export function photoRequired() {
  return new BadRequestException({
    statusCode: HttpStatus.BAD_REQUEST,
    code: "photo_required",
    message: 'Exactly one file in the field "file" is required',
  });
}

export function invalidIdempotencyKey() {
  return new BadRequestException({
    statusCode: HttpStatus.BAD_REQUEST,
    code: "invalid_idempotency_key",
    message: "Idempotency-Key must be 32 lowercase hex characters",
  });
}

export function selfConfirmationRequired() {
  return new ForbiddenException({
    statusCode: HttpStatus.FORBIDDEN,
    code: "self_confirmation_required",
    message: "Own account can be deleted only with email confirmation",
  });
}

export function idempotencyKeyConflict() {
  return new ConflictException({
    statusCode: HttpStatus.CONFLICT,
    code: "idempotency_key_conflict",
    message: "Idempotency-Key is already used for another user",
  });
}

export function deletionInconsistent() {
  return new ServiceUnavailableException({
    statusCode: HttpStatus.SERVICE_UNAVAILABLE,
    code: "deletion_inconsistent",
    message: "User deletion is temporarily unavailable",
  });
}

export function isJobKeyConflict(error: unknown) {
  if (!(error instanceof QueryFailedError)) {
    return false;
  }
  const driverError = error.driverError as {
    code?: string;
    constraint?: string;
  };
  return (
    driverError.code === "23505" &&
    DELETION_JOB_KEY_CONSTRAINTS.includes(driverError.constraint ?? "")
  );
}

export function invalidDeletionReceipt() {
  return new BadRequestException({
    statusCode: HttpStatus.BAD_REQUEST,
    code: "invalid_deletion_receipt",
    message: "Deletion-Receipt must be 32 lowercase hex characters",
  });
}

export function deletionJobNotFound() {
  return new NotFoundException({
    statusCode: HttpStatus.NOT_FOUND,
    code: "deletion_job_not_found",
    message: "Deletion job not found",
  });
}
