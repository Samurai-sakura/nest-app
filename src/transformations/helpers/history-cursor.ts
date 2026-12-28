const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;

export interface HistoryPosition {
  createdAt: Date;
  id: string;
}

export function encodeHistoryCursor(position: HistoryPosition): string {
  return Buffer.from(
    JSON.stringify({ c: position.createdAt.toISOString(), i: position.id }),
  ).toString("base64url");
}

export function decodeHistoryCursor(cursor: string): HistoryPosition | null {
  if (!BASE64URL_PATTERN.test(cursor)) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const { c, i, ...rest } = payload as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return null;
  if (typeof c !== "string" || !TIMESTAMP_PATTERN.test(c)) return null;
  if (typeof i !== "string" || !UUID_PATTERN.test(i)) return null;
  const createdAt = new Date(c);
  if (Number.isNaN(createdAt.getTime()) || createdAt.toISOString() !== c) return null;
  return { createdAt, id: i.toLowerCase() };
}
