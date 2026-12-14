import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectDataSource } from "@nestjs/typeorm";
import { DataSource, EntityManager, QueryFailedError } from "typeorm";
import type { UserStatus } from "../entities/user.entity";
import type { UserListResponse } from "../dto/user-list.dto";
import { toUserProfile } from "../helpers/user-profile";
import { usersUnavailable } from "../helpers/users-errors";
import { isDatabaseUnavailable } from "../../common/errors/database-unavailable";
import type { ParsedUserListRequest } from "../helpers/user-list-query";
import {
  CursorKeyRing,
  CursorPosition,
  NormalizedUserListQuery,
  cursorWindow,
  decodeUserListCursor,
  encodeUserListCursor,
  invalidCursor,
  parseCursorKeyRing,
} from "../helpers/user-list-cursor";

export const USER_LIST_STATEMENT_TIMEOUT_MS = 2000;
export const USER_LIST_SLOW_QUERY_MS = 500;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const QUERY_CANCELED = "57014";
const UTC_MICROSECONDS = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;

const ORDERINGS = {
  createdAt: { columns: `"created_at", "id"`, tuple: `("created_at", "id")`, cast: ["timestamptz", "uuid"] },
  id: { columns: `"id", "created_at"`, tuple: `("id", "created_at")`, cast: ["uuid", "timestamptz"] },
} as const;

const DIRECTIONS = {
  asc: { keyword: "ASC", after: ">" },
  desc: { keyword: "DESC", after: "<" },
} as const;

interface UserListRow {
  id: string;
  email: string;
  display_name: string | null;
  photo_key: string | null;
  status: UserStatus;
  created_at: Date;
  created_at_text: string;
  updated_at: Date;
}

@Injectable()
export class UserListService {
  private readonly logger = new Logger(UserListService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService,
  ) {}

  public async list({ query, cursor }: ParsedUserListRequest): Promise<UserListResponse> {
    const ring = this.keyRing();
    const now = new Date();
    const continued = cursor === null ? null : decodeUserListCursor(ring, cursor, query, now);
    if (continued && !this.hasValidTuple(query, continued)) {
      throw invalidCursor();
    }

    if (query.searchBy === "id" && !UUID_PATTERN.test(query.q!)) {
      return { items: [], nextCursor: null };
    }

    const { rows, snapshotAt } = await this.fetch(query, continued);

    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    const nextCursor =
      rows.length > query.limit && last
        ? encodeUserListCursor(ring, query, {
            snapshotAt,
            ...this.lastTuple(query, last),
            ...(continued
              ? { issuedAt: continued.issuedAt, expiresAt: continued.expiresAt }
              : cursorWindow(now)),
          })
        : null;

    const baseUrl = this.config.getOrThrow<string>("PUBLIC_API_BASE_URL");
    return {
      items: page.map((row) =>
        toUserProfile(
          {
            id: row.id,
            email: row.email,
            displayName: row.display_name,
            photoKey: row.photo_key,
            status: row.status,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
          },
          baseUrl,
        ),
      ),
      nextCursor,
    };
  }

  private async fetch(query: NormalizedUserListQuery, continued: CursorPosition | null) {
    try {
      return await this.dataSource.transaction(async (manager) => {
        await manager.query(`SET LOCAL statement_timeout = ${USER_LIST_STATEMENT_TIMEOUT_MS}`);
        const snapshotAt = continued?.snapshotAt ?? (await this.databaseNow(manager));
        const { sql, params } = this.buildQuery(query, snapshotAt, continued);
        const startedAt = Date.now();
        const rows: UserListRow[] = await manager.query(sql, params);
        this.reportSlowQuery(query, continued, Date.now() - startedAt);
        return { rows, snapshotAt };
      });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      const code = this.errorCode(error);
      if (code === QUERY_CANCELED) {
        this.logger.error("User list query timed out");
        throw usersUnavailable();
      }
      if (isDatabaseUnavailable(error) || error instanceof QueryFailedError) {
        this.logger.error(`User list query failed errorCode=${code}`);
        throw usersUnavailable();
      }
      throw error;
    }
  }

  private reportSlowQuery(
    query: NormalizedUserListQuery,
    continued: CursorPosition | null,
    durationMs: number,
  ) {
    if (durationMs < USER_LIST_SLOW_QUERY_MS) {
      return;
    }
    this.logger.warn(
      `User list query slow durationMs=${durationMs} thresholdMs=${USER_LIST_SLOW_QUERY_MS} ` +
        `searchBy=${query.searchBy ?? "none"} status=${query.status ? "present" : "absent"} ` +
        `sort=${query.sort} order=${query.order} limit=${query.limit} page=${continued ? "next" : "first"}`,
    );
  }

  private async databaseNow(manager: EntityManager): Promise<string> {
    const [{ now }] = await manager.query(
      `SELECT to_char(now() AT TIME ZONE 'UTC', ${UTC_MICROSECONDS}) AS "now"`,
    );
    return now;
  }

  private buildQuery(
    query: NormalizedUserListQuery,
    snapshotAt: string,
    continued: CursorPosition | null,
  ) {
    const params: unknown[] = [];
    const param = (value: unknown) => {
      params.push(value);
      return `$${params.length}`;
    };
    const ordering = ORDERINGS[query.sort];
    const direction = DIRECTIONS[query.order];

    const where = [`"created_at" < ${param(snapshotAt)}::timestamptz`];
    if (query.status) {
      where.push(`"status" = ${param(query.status)}`);
    }
    if (query.searchBy === "id") {
      where.push(`"id" = ${param(query.q)}::uuid`);
    } else if (query.searchBy === "email") {
      where.push(`"email" LIKE ${param(likePrefix(query.q!))} ESCAPE '\\'`);
    } else if (query.searchBy === "displayName") {
      where.push(
        `"display_name" IS NOT NULL`,
        `lower(normalize("display_name", NFC)) LIKE lower(${param(likePrefix(query.q!))}) ESCAPE '\\'`,
      );
    }
    if (continued) {
      const [first, second] = ordering.cast;
      where.push(
        `${ordering.tuple} ${direction.after} (${param(continued.lastSortValue)}::${first}, ${param(continued.lastTieBreaker)}::${second})`,
      );
    }

    const sql = `
      SELECT "id", "email", "display_name", "photo_key", "status",
        "created_at", "updated_at",
        to_char("created_at" AT TIME ZONE 'UTC', ${UTC_MICROSECONDS}) AS "created_at_text"
      FROM "users"
      WHERE ${where.join(" AND ")}
      ORDER BY ${ordering.columns
        .split(", ")
        .map((column) => `${column} ${direction.keyword}`)
        .join(", ")}
      LIMIT ${param(query.limit + 1)}
    `;
    return { sql, params };
  }

  private lastTuple(
    query: NormalizedUserListQuery,
    row: UserListRow,
  ): Pick<CursorPosition, "lastSortValue" | "lastTieBreaker"> {
    return query.sort === "createdAt"
      ? { lastSortValue: row.created_at_text, lastTieBreaker: row.id }
      : { lastSortValue: row.id, lastTieBreaker: row.created_at_text };
  }

  private hasValidTuple(query: NormalizedUserListQuery, position: CursorPosition) {
    const id = query.sort === "createdAt" ? position.lastTieBreaker : position.lastSortValue;
    return UUID_PATTERN.test(id);
  }

  private keyRing(): CursorKeyRing {
    const result = parseCursorKeyRing(
      this.config.get<string>("USER_LIST_CURSOR_HMAC_KEYS"),
      this.config.get<string>("USER_LIST_CURSOR_ACTIVE_KEY_ID"),
    );
    if (!result.ok) {
      this.logger.error(`User list cursor keys are not ready reason=${result.reason}`);
      throw new ServiceUnavailableException({
        statusCode: HttpStatus.SERVICE_UNAVAILABLE,
        code: "user_list_unavailable",
        message: "User list is temporarily unavailable",
      });
    }
    return result.ring;
  }

  private errorCode(error: unknown) {
    const source = error instanceof QueryFailedError ? error.driverError : error;
    const code = (source as { code?: unknown } | null)?.code;
    return typeof code === "string" ? code : "unknown";
  }
}

function likePrefix(value: string) {
  return `${value.replace(/[\\%_]/g, "\\$&")}%`;
}
