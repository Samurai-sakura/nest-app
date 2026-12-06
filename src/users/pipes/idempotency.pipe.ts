import { Injectable, PipeTransform } from "@nestjs/common";
import { invalidIdempotencyKey } from "../helpers/users-errors";

export const IDEMPOTENCY_KEY_PATTERN = /^[0-9a-f]{32}$/;

@Injectable()
export class IdempotencyKeyPipe implements PipeTransform<unknown, string> {
  transform(value: unknown): string {
    if (typeof value !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(value)) {
      throw invalidIdempotencyKey();
    }
    return value;
  }
}
