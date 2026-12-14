import { existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

export const TEST_DB = "backend_app_test";

const envFile = join(__dirname, "..", ".env");
if (existsSync(envFile)) {
  process.loadEnvFile(envFile);
}

process.env.POSTGRES_DB = TEST_DB;
process.env.RBAC_BOOTSTRAP_ADMIN_USER_ID = "";
process.env.APP_URL = "http://localhost:3200";
process.env.FRONTEND_ORIGIN = "http://localhost:3200";
process.env.PUBLIC_API_BASE_URL = "http://localhost:3200";
process.env.PHOTO_STORAGE_DRIVER = "local";
process.env.PHOTO_STORAGE_DIR = join(tmpdir(), "backend-app-e2e-photos");
process.env.CONFIRMATION_HMAC_SECRET = "e2e-registration-confirmation-hmac-key";
process.env.JWT_ACCESS_SECRET = "e2e-jwt-access-secret-0123456789abcdef";
process.env.JWT_REFRESH_SECRET = "e2e-jwt-refresh-secret-0123456789abcdef";
process.env.LOGIN_CHALLENGE_HMAC_KEY = "e2e-login-challenge-hmac-key-0123456789";
process.env.LOG_EMAIL_HMAC_KEY = "e2e-log-email-hmac-key-0123456789abcdef";
process.env.JWT_ISSUER = "backend-app";
process.env.JWT_AUDIENCE = "backend-app";
process.env.LOGIN_EMAIL_CONFIRMATION_ENABLED = "false";
process.env.LOGIN_EMAIL_CONFIRMATION_METHOD = "otp";
process.env.EMAIL_CHANGE_METHOD = "otp";
process.env.EMAIL_CHANGE_HMAC_KEY = "e2e-email-change-hmac-key-0123456789abc";
process.env.DELETION_CONFIRMATION_METHOD = "otp";
process.env.DELETION_CHALLENGE_HMAC_KEY = "e2e-deletion-challenge-hmac-key-0123456789";
process.env.DELETION_WORKER_LEASE_SECONDS = "300";
process.env.USER_LIST_CURSOR_HMAC_KEYS = "e2e1:e2e-user-list-cursor-key-one-0123456789,e2e0:e2e-user-list-cursor-key-old-0123456789";
process.env.USER_LIST_CURSOR_ACTIVE_KEY_ID = "e2e1";
process.env.REGISTRATION_RATE_LIMIT = "1000";
process.env.REGISTRATION_RATE_TTL_SECONDS = "60";
