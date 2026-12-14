import { BadRequestException, HttpStatus } from "@nestjs/common";
import type { UserStatus } from "../entities/user.entity";
import {
  invalidCursor,
  type NormalizedUserListQuery,
  type UserListOrder,
  type UserListSearchBy,
  type UserListSort,
} from "./user-list-cursor";

export const USER_LIST_DEFAULT_LIMIT = 20;
export const USER_LIST_MAX_LIMIT = 100;
export const USER_LIST_CURSOR_MAX_LENGTH = 2048;

export const USER_LIST_PARAMS = ["cursor", "limit", "searchBy", "q", "status", "sort", "order"] as const;
export const USER_LIST_SEARCH_FIELDS: readonly UserListSearchBy[] = ["id", "email", "displayName"];
export const USER_LIST_STATUSES: readonly UserStatus[] = [
  "pending",
  "active",
  "blocked",
  "deleting",
  "deleted",
];
export const USER_LIST_SORTS: readonly UserListSort[] = ["createdAt", "id"];
export const USER_LIST_ORDERS: readonly UserListOrder[] = ["asc", "desc"];

const LIMIT_PATTERN = /^[1-9]\d{0,2}$/;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const EMAIL_PREFIX_PATTERN = /^[\x21-\x7E]{3,254}$/;
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/;
const NAME_MIN = 3;
const NAME_MAX = 80;

export interface ParsedUserListRequest {
  query: NormalizedUserListQuery;
  cursor: string | null;
}

export function parseUserListQuery(raw: unknown): ParsedUserListRequest {
  const params = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const errors: string[] = [];

  for (const name of Object.keys(params)) {
    if (!(USER_LIST_PARAMS as readonly string[]).includes(name)) {
      errors.push(`unknown query parameter ${safeName(name)}`);
    }
  }
  const value = (name: (typeof USER_LIST_PARAMS)[number]): string | undefined => {
    const item = params[name];
    if (item === undefined) return undefined;
    if (typeof item !== "string") {
      errors.push(`${name} must be given once`);
      return undefined;
    }
    return item;
  };

  const rawCursor = value("cursor");
  const rawLimit = value("limit");
  const rawSearchBy = value("searchBy");
  const rawQ = value("q");
  const rawStatus = value("status");
  const rawSort = value("sort");
  const rawOrder = value("order");

  let limit = USER_LIST_DEFAULT_LIMIT;
  if (rawLimit !== undefined) {
    if (LIMIT_PATTERN.test(rawLimit) && Number(rawLimit) <= USER_LIST_MAX_LIMIT) {
      limit = Number(rawLimit);
    } else {
      errors.push(`limit must be an integer from 1 to ${USER_LIST_MAX_LIMIT}`);
    }
  }

  const status = oneOf(rawStatus, USER_LIST_STATUSES, "status", errors);
  const sort = oneOf(rawSort, USER_LIST_SORTS, "sort", errors) ?? "createdAt";
  const order = oneOf(rawOrder, USER_LIST_ORDERS, "order", errors) ?? "desc";
  const searchBy = oneOf(rawSearchBy, USER_LIST_SEARCH_FIELDS, "searchBy", errors);

  let q: string | null = null;
  if ((rawSearchBy === undefined) !== (rawQ === undefined)) {
    errors.push("searchBy and q must be given together");
  } else if (searchBy && rawQ !== undefined) {
    q = normalizeSearch(searchBy, rawQ, errors);
  }

  if (errors.length > 0) {
    throw new BadRequestException({
      statusCode: HttpStatus.BAD_REQUEST,
      code: "validation_failed",
      message: errors,
    });
  }

  if (
    rawCursor !== undefined &&
    (rawCursor.length === 0 || rawCursor.length > USER_LIST_CURSOR_MAX_LENGTH)
  ) {
    throw invalidCursor();
  }

  return {
    query: { limit, searchBy: searchBy ?? null, q, status: status ?? null, sort, order },
    cursor: rawCursor ?? null,
  };
}

function normalizeSearch(searchBy: UserListSearchBy, raw: string, errors: string[]): string | null {
  if (searchBy === "id") {
    if (!ID_PATTERN.test(raw)) {
      errors.push("q for searchBy=id must be 1 to 128 letters, digits, _ or -");
      return null;
    }
    return raw;
  }

  if (searchBy === "email") {
    const email = raw.trim().toLowerCase();
    if (!EMAIL_PREFIX_PATTERN.test(email)) {
      errors.push("q for searchBy=email must be 3 to 254 visible ASCII characters without spaces");
      return null;
    }
    return email;
  }

  const name = raw.trim().normalize("NFC");
  const length = [...name].length;
  if (length < NAME_MIN || length > NAME_MAX || CONTROL_CHARS.test(name)) {
    errors.push(
      `q for searchBy=displayName must be ${NAME_MIN} to ${NAME_MAX} characters without control characters`,
    );
    return null;
  }
  return name;
}

function oneOf<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
  name: string,
  errors: string[],
): T | undefined {
  if (raw === undefined) return undefined;
  if ((allowed as readonly string[]).includes(raw)) return raw as T;
  errors.push(`${name} must be one of ${allowed.join(", ")}`);
  return undefined;
}

function safeName(name: string) {
  return /^[A-Za-z0-9_.[\]-]{1,64}$/.test(name) ? name : "(invalid name)";
}
