import { isAbsolute, relative, resolve } from "path";
import { parseCursorKeyRing } from "../users/helpers/user-list-cursor";

const MIN_SECRET_BYTES = 32;
const DEFAULT_PHOTO_DIR = "storage/photos";

const SECRET_KEYS = [
  "CONFIRMATION_HMAC_SECRET",
  "JWT_ACCESS_SECRET",
  "JWT_REFRESH_SECRET",
  "LOGIN_CHALLENGE_HMAC_KEY",
  "LOG_EMAIL_HMAC_KEY",
  "EMAIL_CHANGE_HMAC_KEY",
  "DELETION_CHALLENGE_HMAC_KEY",
];

const REQUIRED_KEYS = [
  "POSTGRES_USER",
  "POSTGRES_PASSWORD",
  "POSTGRES_DB",
  "DB_HOST",
  "SMTP_HOST",
  "MAIL_FROM",
  "JWT_ISSUER",
  "JWT_AUDIENCE",
];

const POSITIVE_INT_KEYS = [
  "POSTGRES_PORT",
  "SMTP_PORT",
  "REGISTRATION_RATE_LIMIT",
  "REGISTRATION_RATE_TTL_SECONDS",
];

const BOOLEAN_KEYS = [
  "REGISTRATION_CONFIRM_ENABLED",
  "LOGIN_EMAIL_CONFIRMATION_ENABLED",
];

const METHOD_KEYS = [
  "REGISTRATION_CONFIRM_METHOD",
  "LOGIN_EMAIL_CONFIRMATION_METHOD",
  "EMAIL_CHANGE_METHOD",
  "DELETION_CONFIRMATION_METHOD",
];

const S3_REQUIRED_KEYS = [
  "S3_ENDPOINT",
  "S3_REGION",
  "S3_BUCKET",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
];

const CURSOR_RING_ERRORS = {
  missing: "USER_LIST_CURSOR_HMAC_KEYS and USER_LIST_CURSOR_ACTIVE_KEY_ID are required",
  malformed: "USER_LIST_CURSOR_HMAC_KEYS must be a comma-separated list of kid:secret",
  duplicate_kid: "USER_LIST_CURSOR_HMAC_KEYS must not repeat a kid",
  short_key: `USER_LIST_CURSOR_HMAC_KEYS secrets must be at least ${MIN_SECRET_BYTES} bytes`,
  unknown_active_kid: "USER_LIST_CURSOR_ACTIVE_KEY_ID must name a kid from USER_LIST_CURSOR_HMAC_KEYS",
} as const;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isWithin(path: string, parent: string) {
  const rel = relative(parent, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function isPositiveInt(value: string) {
  return /^\d+$/.test(value) && Number(value) > 0;
}

function parseHttpUrl(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

// сообщения содержат только имена переменных, значения ключей в журнал не попадают
export function validateEnv(config: Record<string, unknown>) {
  const errors: string[] = [];
  const read = (key: string) =>
    typeof config[key] === "string" ? (config[key] as string) : "";

  for (const key of REQUIRED_KEYS) {
    if (!read(key).trim()) {
      errors.push(`${key} is required`);
    }
  }

  for (const key of POSITIVE_INT_KEYS) {
    if (!isPositiveInt(read(key))) {
      errors.push(`${key} must be a positive integer`);
    }
  }
  for (const key of ["PORT", "DELETION_WORKER_LEASE_SECONDS", "TRANSFORM_TMP_MAX_AGE_MINUTES"]) {
    if (read(key) && !isPositiveInt(read(key))) {
      errors.push(`${key} must be a positive integer`);
    }
  }

  for (const key of BOOLEAN_KEYS) {
    if (!["true", "false"].includes(read(key))) {
      errors.push(`${key} must be true or false`);
    }
  }

  for (const key of METHOD_KEYS) {
    if (!["otp", "magic_link"].includes(read(key))) {
      errors.push(`${key} must be otp or magic_link`);
    }
  }

  if (read("AUTH_COOKIE_SAME_SITE") && !["strict", "none"].includes(read("AUTH_COOKIE_SAME_SITE"))) {
    errors.push("AUTH_COOKIE_SAME_SITE must be strict or none");
  }

  if (!parseHttpUrl(read("APP_URL"))) {
    errors.push("APP_URL must be an http(s) URL");
  }
  if (parseHttpUrl(read("FRONTEND_ORIGIN"))?.origin !== read("FRONTEND_ORIGIN")) {
    errors.push("FRONTEND_ORIGIN must be an origin like https://example.com");
  }

  const publicApiBaseUrl = parseHttpUrl(read("PUBLIC_API_BASE_URL"));
  if (!publicApiBaseUrl || publicApiBaseUrl.search || publicApiBaseUrl.hash) {
    errors.push("PUBLIC_API_BASE_URL must be an http(s) URL without query or fragment");
  } else if (
    publicApiBaseUrl.protocol !== "https:" &&
    !LOCAL_HOSTS.has(publicApiBaseUrl.hostname)
  ) {
    errors.push("PUBLIC_API_BASE_URL must use https outside localhost");
  }

  const storageDriver = read("PHOTO_STORAGE_DRIVER") || "local";
  if (!["local", "s3"].includes(storageDriver)) {
    errors.push("PHOTO_STORAGE_DRIVER must be local or s3");
  } else if (storageDriver === "local" && read("NODE_ENV") === "production") {
    errors.push("PHOTO_STORAGE_DRIVER must be s3 when NODE_ENV is production");
  }
  if (storageDriver === "s3") {
    for (const key of S3_REQUIRED_KEYS) {
      if (!read(key).trim()) {
        errors.push(`${key} is required for PHOTO_STORAGE_DRIVER=s3`);
      }
    }
    if (read("S3_ENDPOINT") && !parseHttpUrl(read("S3_ENDPOINT"))) {
      errors.push("S3_ENDPOINT must be an http(s) URL");
    }
  }
  if (read("S3_CREATE_BUCKET") && !["true", "false"].includes(read("S3_CREATE_BUCKET"))) {
    errors.push("S3_CREATE_BUCKET must be true or false");
  }

  if (read("TRANSFORM_TMP_DIR")) {
    const tempDir = resolve(read("TRANSFORM_TMP_DIR"));
    const photoDir = resolve(read("PHOTO_STORAGE_DIR") || DEFAULT_PHOTO_DIR);
    if (isWithin(tempDir, photoDir) || isWithin(photoDir, tempDir)) {
      errors.push("TRANSFORM_TMP_DIR must not overlap PHOTO_STORAGE_DIR");
    }
  }

  const adminUserId = read("RBAC_BOOTSTRAP_ADMIN_USER_ID");
  if (adminUserId && !UUID_PATTERN.test(adminUserId)) {
    errors.push("RBAC_BOOTSTRAP_ADMIN_USER_ID must be a user id (uuid)");
  }

  for (const key of SECRET_KEYS) {
    if (Buffer.byteLength(read(key)) < MIN_SECRET_BYTES) {
      errors.push(`${key} must be at least ${MIN_SECRET_BYTES} bytes`);
    }
  }
  const secrets = SECRET_KEYS.map(read).filter(Boolean);
  if (new Set(secrets).size !== secrets.length) {
    errors.push(`${SECRET_KEYS.join(", ")} must all be different`);
  }

  const cursorRing = parseCursorKeyRing(
    read("USER_LIST_CURSOR_HMAC_KEYS"),
    read("USER_LIST_CURSOR_ACTIVE_KEY_ID"),
  );
  if (!cursorRing.ok) {
    errors.push(CURSOR_RING_ERRORS[cursorRing.reason]);
  } else {
    const cursorSecrets = [...cursorRing.ring.keys.values()];
    if (
      new Set(cursorSecrets).size !== cursorSecrets.length ||
      cursorSecrets.some((value) => secrets.includes(value))
    ) {
      errors.push(
        `USER_LIST_CURSOR_HMAC_KEYS must differ from each other and from ${SECRET_KEYS.join(", ")}`,
      );
    }
  }

  if (errors.length > 0) {
    throw new Error(
      `Invalid environment configuration:\n- ${errors.join("\n- ")}`,
    );
  }
  return config;
}
