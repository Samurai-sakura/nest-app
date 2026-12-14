import { BadRequestException, HttpStatus } from "@nestjs/common";
import { createHmac, timingSafeEqual } from "crypto";
import type { UserStatus } from "../entities/user.entity";

export const USER_LIST_CURSOR_VERSION = 1;
export const USER_LIST_CURSOR_TTL_MS = 15 * 60 * 1000;
export const USER_LIST_CURSOR_CLOCK_SKEW_MS = 30 * 1000;
export const USER_LIST_CURSOR_MIN_KEY_BYTES = 32;

const QUERY_TAG_DOMAIN = "users-list-query";
const SIGNATURE_DOMAIN = "users-list-cursor";
const KID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
const PAYLOAD_KEYS = [
  "v",
  "kid",
  "sort",
  "order",
  "snapshotAt",
  "lastSortValue",
  "lastTieBreaker",
  "queryTag",
  "issuedAt",
  "expiresAt",
] as const;

export type UserListSort = "createdAt" | "id";
export type UserListOrder = "asc" | "desc";
export type UserListSearchBy = "id" | "email" | "displayName";

export interface NormalizedUserListQuery {
  limit: number;
  searchBy: UserListSearchBy | null;
  q: string | null;
  status: UserStatus | null;
  sort: UserListSort;
  order: UserListOrder;
}

export interface CursorPosition {
  snapshotAt: string;
  lastSortValue: string;
  lastTieBreaker: string;
  issuedAt: string;
  expiresAt: string;
}

export interface UserListCursorPayload extends CursorPosition {
  v: number;
  kid: string;
  sort: UserListSort;
  order: UserListOrder;
  queryTag: string;
}

export interface CursorKeyRing {
  activeKid: string;
  keys: ReadonlyMap<string, string>;
}

export type KeyRingResult =
  | { ok: true; ring: CursorKeyRing }
  | {
      ok: false;
      reason: "missing" | "malformed" | "duplicate_kid" | "short_key" | "unknown_active_kid";
    };

export function invalidCursor() {
  return new BadRequestException({
    statusCode: HttpStatus.BAD_REQUEST,
    code: "invalid_cursor",
    message: "Cursor is invalid or expired, start from the first page",
  });
}

export function parseCursorKeyRing(
  rawKeys: string | undefined,
  activeKid: string | undefined,
): KeyRingResult {
  if (!rawKeys?.trim() || !activeKid?.trim()) {
    return { ok: false, reason: "missing" };
  }

  const keys = new Map<string, string>();
  for (const entry of rawKeys.split(",")) {
    const separator = entry.indexOf(":");
    if (separator <= 0) {
      return { ok: false, reason: "malformed" };
    }
    const kid = entry.slice(0, separator).trim();
    const secret = entry.slice(separator + 1).trim();
    if (!KID_PATTERN.test(kid)) {
      return { ok: false, reason: "malformed" };
    }
    if (keys.has(kid)) {
      return { ok: false, reason: "duplicate_kid" };
    }
    if (Buffer.byteLength(secret) < USER_LIST_CURSOR_MIN_KEY_BYTES) {
      return { ok: false, reason: "short_key" };
    }
    keys.set(kid, secret);
  }

  const active = activeKid.trim();
  if (!keys.has(active)) {
    return { ok: false, reason: "unknown_active_kid" };
  }
  return { ok: true, ring: { activeKid: active, keys } };
}

export function userListQueryTag(key: string, query: NormalizedUserListQuery) {
  const canonical = JSON.stringify([
    query.limit,
    query.searchBy,
    query.q,
    query.status,
    query.sort,
    query.order,
  ]);
  return hmac(key, QUERY_TAG_DOMAIN, canonical);
}

export function encodeUserListCursor(
  ring: CursorKeyRing,
  query: NormalizedUserListQuery,
  position: CursorPosition,
): string {
  const kid = ring.activeKid;
  const key = ring.keys.get(kid)!;
  const payload: UserListCursorPayload = {
    v: USER_LIST_CURSOR_VERSION,
    kid,
    sort: query.sort,
    order: query.order,
    snapshotAt: position.snapshotAt,
    lastSortValue: position.lastSortValue,
    lastTieBreaker: position.lastTieBreaker,
    queryTag: userListQueryTag(key, query),
    issuedAt: position.issuedAt,
    expiresAt: position.expiresAt,
  };
  const ordered = Object.fromEntries(PAYLOAD_KEYS.map((name) => [name, payload[name]]));
  const body = Buffer.from(JSON.stringify(ordered)).toString("base64url");
  return `${body}.${hmac(key, SIGNATURE_DOMAIN, body)}`;
}

export function decodeUserListCursor(
  ring: CursorKeyRing,
  cursor: string,
  query: NormalizedUserListQuery,
  now: Date = new Date(),
): UserListCursorPayload {
  const parts = cursor.split(".");
  if (parts.length !== 2 || !parts.every((part) => BASE64URL_PATTERN.test(part))) {
    throw invalidCursor();
  }
  const [body, signature] = parts;

  const payload = parsePayload(body);
  const key = typeof payload?.kid === "string" ? ring.keys.get(payload.kid) : undefined;
  if (!payload || key === undefined) {
    throw invalidCursor();
  }
  if (!safeEqual(signature, hmac(key, SIGNATURE_DOMAIN, body))) {
    throw invalidCursor();
  }
  if (!isValidPayload(payload, query, now)) {
    throw invalidCursor();
  }
  if (!safeEqual(payload.queryTag, userListQueryTag(key, query))) {
    throw invalidCursor();
  }
  return payload;
}

export function cursorWindow(now: Date) {
  return {
    issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + USER_LIST_CURSOR_TTL_MS).toISOString(),
  };
}

function parsePayload(body: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return null;
    }
    const keys = Object.keys(value);
    if (
      keys.length !== PAYLOAD_KEYS.length ||
      !PAYLOAD_KEYS.every((name) => keys.includes(name))
    ) {
      return null;
    }
    return value as Record<string, unknown>;
  } catch {
    return null;
  }
}

function isValidPayload(
  payload: Record<string, unknown>,
  query: NormalizedUserListQuery,
  now: Date,
): payload is Record<string, unknown> & UserListCursorPayload {
  const { v, sort, order, snapshotAt, lastSortValue, lastTieBreaker, queryTag, issuedAt, expiresAt } =
    payload;

  if (v !== USER_LIST_CURSOR_VERSION || sort !== query.sort || order !== query.order) {
    return false;
  }
  if (typeof queryTag !== "string" || !BASE64URL_PATTERN.test(queryTag)) {
    return false;
  }
  if (![snapshotAt, issuedAt, expiresAt].every(isTimestamp)) {
    return false;
  }
  const [lastCreatedAt, lastId] =
    sort === "createdAt" ? [lastSortValue, lastTieBreaker] : [lastTieBreaker, lastSortValue];
  if (!isTimestamp(lastCreatedAt) || typeof lastId !== "string" || !ID_PATTERN.test(lastId)) {
    return false;
  }

  const issued = Date.parse(issuedAt as string);
  const expires = Date.parse(expiresAt as string);
  return (
    issued <= now.getTime() + USER_LIST_CURSOR_CLOCK_SKEW_MS &&
    expires - issued === USER_LIST_CURSOR_TTL_MS &&
    now.getTime() < expires
  );
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && TIMESTAMP_PATTERN.test(value) && !Number.isNaN(Date.parse(value));
}

function hmac(key: string, domain: string, value: string) {
  return createHmac("sha256", key).update(`${domain}\n${value}`).digest("base64url");
}

function safeEqual(actual: string, expected: string) {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
