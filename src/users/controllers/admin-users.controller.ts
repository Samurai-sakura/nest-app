import {
  Controller,
  Get,
  HttpException,
  Logger,
  Query,
  UseGuards,
} from "@nestjs/common";
import {
  ApiBadRequestResponse,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from "@nestjs/swagger";
import { Throttle, ThrottlerGuard } from "@nestjs/throttler";
import { RequirePermission } from "../../access-control/authorization/decorators/require-permission.decorator";
import { CurrentUserId } from "../../access-control/authorization/decorators/current-user-id.decorator";
import { ErrorResponse } from "../../common/dto/error-response.dto";
import { UserListResponse } from "../dto/user-list.dto";
import { UserListService } from "../services/user-list.service";
import { UserListLimiter } from "../services/user-list-limiter.service";
import {
  USER_LIST_DEFAULT_LIMIT,
  USER_LIST_MAX_LIMIT,
  USER_LIST_ORDERS,
  USER_LIST_PARAMS,
  USER_LIST_SEARCH_FIELDS,
  USER_LIST_SORTS,
  USER_LIST_STATUSES,
  parseUserListQuery,
} from "../helpers/user-list-query";

export const USER_LIST_IP_LIMIT = 120;

@ApiTags("Admin Users")
@Controller("admin/users")
export class AdminUsersController {
  private readonly logger = new Logger("UserListAudit");

  constructor(
    private readonly userListService: UserListService,
    private readonly limiter: UserListLimiter,
  ) {}

  @Get()
  @ApiOperation({
    summary: "Список всех пользователей",
    description:
      "Требует действующий access активного пользователя и users@list; право проверяется до разбора параметров и чтения пользователей, имя роли не учитывается. Страница содержит канонические профили из семи полей с полным email. Пагинация по cursor: первая страница фиксирует snapshotAt по часам базы, пользователи, созданные позже, в текущий обход не попадают. Cursor подписан, действует 15 минут с первой страницы и принимается только с теми же limit, searchBy, q, status, sort и order. Порядок полный: createdAt или id с вторым неизменяемым полем. totalCount не возвращается, nextCursor: null означает конец обхода. Другие параметры и повтор параметра дают 400.",
  })
  @ApiQuery({
    name: "cursor",
    required: false,
    description: "nextCursor из предыдущей страницы; на первой странице отсутствует",
  })
  @ApiQuery({
    name: "limit",
    required: false,
    schema: {
      type: "integer",
      minimum: 1,
      maximum: USER_LIST_MAX_LIMIT,
      default: USER_LIST_DEFAULT_LIMIT,
    },
    description: "Размер страницы; значение больше 100 отклоняется, а не обрезается",
  })
  @ApiQuery({
    name: "searchBy",
    required: false,
    enum: USER_LIST_SEARCH_FIELDS,
    description: "Поле поиска; передаётся только вместе с q",
  })
  @ApiQuery({
    name: "q",
    required: false,
    description:
      "id: точное значение, 1–128 символов [A-Za-z0-9_-]; email: буквальный префикс после обрезки и lower case, 3–254 видимых ASCII без пробелов; displayName: буквальный префикс после обрезки и NFC, 3–80 символов без управляющих. % и _ не являются шаблонами",
  })
  @ApiQuery({ name: "status", required: false, enum: USER_LIST_STATUSES })
  @ApiQuery({
    name: "sort",
    required: false,
    enum: USER_LIST_SORTS,
    schema: { default: "createdAt" },
  })
  @ApiQuery({
    name: "order",
    required: false,
    enum: USER_LIST_ORDERS,
    schema: { default: "desc" },
  })
  @ApiOkResponse({
    description: "Страница профилей и cursor следующей страницы",
    type: UserListResponse,
  })
  @ApiBadRequestResponse({
    description:
      "validation_failed: неизвестный или повторённый параметр, limit вне 1–100, неверные searchBy, q, status, sort или order; invalid_cursor: cursor повреждён, истёк, подписан неизвестным ключом или выдан для других параметров",
    type: ErrorResponse,
  })
  @ApiUnauthorizedResponse({
    description: "invalid_session: access отсутствует, невалиден или пользователь не active",
    type: ErrorResponse,
  })
  @ApiForbiddenResponse({
    description: "permission_denied: нет users@list",
    type: ErrorResponse,
  })
  @ApiTooManyRequestsResponse({
    description: "rate_limited: больше 60 запросов пользователя или 120 запросов с IP в минуту",
    type: ErrorResponse,
  })
  @ApiServiceUnavailableResponse({
    description:
      "users_unavailable: база недоступна или запрос дольше 2 секунд; user_list_unavailable: ключи cursor не готовы; authorization_unavailable: RBAC временно недоступен",
    type: ErrorResponse,
  })
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: USER_LIST_IP_LIMIT, ttl: 60_000 } })
  @RequirePermission("users", "list")
  public async listUsers(
    @CurrentUserId() actorUserId: string,
    @Query() raw: Record<string, unknown>,
  ): Promise<UserListResponse> {
    const startedAt = Date.now();
    const params = Object.keys(raw)
      .filter((name) => (USER_LIST_PARAMS as readonly string[]).includes(name))
      .sort()
      .join(",");

    try {
      this.limiter.consume(actorUserId);
      const parsed = parseUserListQuery(raw);
      const page = await this.userListService.list(parsed);

      const { query } = parsed;
      this.logger.log(
        `User list result=success actorUserId=${actorUserId} params=${params || "none"} ` +
          `searchBy=${query.searchBy ?? "none"} status=${query.status ? "present" : "absent"} ` +
          `sort=${query.sort} order=${query.order} limit=${query.limit} ` +
          `items=${page.items.length} hasNext=${page.nextCursor !== null} durationMs=${Date.now() - startedAt}`,
      );
      return page;
    } catch (error) {
      const status = error instanceof HttpException ? error.getStatus() : 500;
      const code =
        error instanceof HttpException
          ? ((error.getResponse() as { code?: string }).code ?? "error")
          : "internal_error";
      const line = `User list result=${code} status=${status} actorUserId=${actorUserId} durationMs=${Date.now() - startedAt}`;
      if (status >= 500) {
        this.logger.error(line);
      } else {
        this.logger.warn(line);
      }
      throw error;
    }
  }
}
