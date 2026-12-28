import { BadRequestException, HttpStatus } from "@nestjs/common";

export const HISTORY_DEFAULT_LIMIT = 20;
export const HISTORY_MAX_LIMIT = 100;
export const HISTORY_PARAMS = ["cursor", "limit"] as const;

const LIMIT_PATTERN = /^[1-9]\d{0,2}$/;
const SAFE_NAME = /^[A-Za-z0-9_.-]{1,32}$/;

export interface HistoryQuery {
  limit: number;
  cursor?: string;
}

export function parseHistoryQuery(raw: unknown): HistoryQuery {
  const params = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const errors: string[] = [];

  for (const name of Object.keys(params)) {
    if (!(HISTORY_PARAMS as readonly string[]).includes(name)) {
      errors.push(`unknown query parameter ${SAFE_NAME.test(name) ? name : "(invalid name)"}`);
    }
  }
  const single = (name: (typeof HISTORY_PARAMS)[number]) => {
    const value = params[name];
    if (value === undefined || typeof value === "string") return value;
    errors.push(`${name} must be given once`);
    return undefined;
  };

  const rawLimit = single("limit");
  const cursor = single("cursor");

  let limit = HISTORY_DEFAULT_LIMIT;
  if (rawLimit !== undefined) {
    if (LIMIT_PATTERN.test(rawLimit) && Number(rawLimit) <= HISTORY_MAX_LIMIT) {
      limit = Number(rawLimit);
    } else {
      errors.push(`limit must be an integer from 1 to ${HISTORY_MAX_LIMIT}`);
    }
  }

  if (errors.length > 0) {
    throw new BadRequestException({
      statusCode: HttpStatus.BAD_REQUEST,
      code: "validation_failed",
      message: errors,
    });
  }
  return cursor === undefined ? { limit } : { limit, cursor };
}

export function invalidHistoryCursor() {
  return new BadRequestException({
    statusCode: HttpStatus.BAD_REQUEST,
    code: "invalid_cursor",
    message: "Cursor is invalid, start from the first page",
  });
}
