import {
  applyDecorators,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Query,
} from "@nestjs/common";
import {
  ApiBadRequestResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiServiceUnavailableResponse,
  ApiTags,
} from "@nestjs/swagger";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import { CurrentUserId } from "../../access-control/authorization/decorators/current-user-id.decorator";
import { RequirePermission } from "../../access-control/authorization/decorators/require-permission.decorator";
import { ErrorResponse } from "../../common/dto/error-response.dto";
import { User } from "../../users/entities/user.entity";
import {
  userNotFound,
  usersUnavailable,
} from "../../users/helpers/users-errors";
import {
  TransformationHistoryResponse,
  toHistoryItem,
} from "../dto/transformation-history.dto";
import {
  HISTORY_DEFAULT_LIMIT,
  HISTORY_MAX_LIMIT,
  HistoryQuery,
  invalidHistoryCursor,
  parseHistoryQuery,
} from "../helpers/history-query";
import { transformationError } from "../helpers/transformation-errors";
import { TransformationHistoryService } from "../services/transformation-history.service";

const HistoryPageQueries = () =>
  applyDecorators(
    ApiQuery({
      name: "cursor",
      required: false,
      description:
        "nextCursor из предыдущей страницы; на первой странице отсутствует",
    }),
    ApiQuery({
      name: "limit",
      required: false,
      schema: {
        type: "integer",
        minimum: 1,
        maximum: HISTORY_MAX_LIMIT,
        default: HISTORY_DEFAULT_LIMIT,
      },
      description: "Размер страницы; значение вне 1–100 отклоняется",
    }),
  );

const BAD_REQUEST = {
  description:
    "validation_failed: неизвестный или повторённый параметр, limit вне 1–100; invalid_cursor: cursor повреждён",
  type: ErrorResponse,
};

@ApiTags("Transformations")
@Controller()
export class TransformationHistoryController {
  constructor(
    private readonly history: TransformationHistoryService,
    @InjectRepository(User)
    private readonly users: Repository<User>,
  ) {}

  @Get("transformations/history")
  @ApiOperation({
    summary: "Собственная история преобразований",
    description:
      "Требует transformations@history. Текстовые и графические попытки в одном списке, сначала новые. Только метаданные: форматы, статус, размеры, длительность и безопасный код ошибки, без содержимого файлов.",
  })
  @HistoryPageQueries()
  @ApiOkResponse({ type: TransformationHistoryResponse })
  @ApiBadRequestResponse(BAD_REQUEST)
  @ApiServiceUnavailableResponse({
    description: "history_unavailable: база истории недоступна",
    type: ErrorResponse,
  })
  @RequirePermission("transformations", "history")
  public async own(
    @CurrentUserId() userId: string,
    @Query() raw: Record<string, unknown>,
  ): Promise<TransformationHistoryResponse> {
    return this.page(userId, parseHistoryQuery(raw));
  }

  @Get("users/:userId/transformations/history")
  @ApiOperation({
    summary: "История преобразований указанного пользователя",
    description:
      "Требует transformations@history_any; право проверяется до разбора параметров и поиска пользователя. Ответ такой же, как у собственной истории.",
  })
  @ApiParam({ name: "userId", format: "uuid" })
  @HistoryPageQueries()
  @ApiOkResponse({ type: TransformationHistoryResponse })
  @ApiBadRequestResponse({
    ...BAD_REQUEST,
    description: `userId не является UUID; ${BAD_REQUEST.description}`,
  })
  @ApiNotFoundResponse({
    description:
      "user_not_found: пользователь не найден; возможен только после проверки права",
    type: ErrorResponse,
  })
  @ApiServiceUnavailableResponse({
    description:
      "history_unavailable: база истории недоступна; users_unavailable: не удалось проверить пользователя",
    type: ErrorResponse,
  })
  @RequirePermission("transformations", "history_any")
  public async ofUser(
    @Param("userId", ParseUUIDPipe) userId: string,
    @Query() raw: Record<string, unknown>,
  ): Promise<TransformationHistoryResponse> {
    const query = parseHistoryQuery(raw);
    let exists: boolean;
    try {
      exists = await this.users.exists({ where: { id: userId } });
    } catch {
      throw usersUnavailable();
    }
    if (!exists) {
      throw userNotFound();
    }
    return this.page(userId, query);
  }

  private async page(
    userId: string,
    { limit, cursor }: HistoryQuery,
  ): Promise<TransformationHistoryResponse> {
    const page = await this.history.listForUser(userId, limit, cursor);
    if (page.status === "invalid_cursor") throw invalidHistoryCursor();
    if (page.status === "unavailable")
      throw transformationError("history_unavailable");
    return {
      items: page.items.map(toHistoryItem),
      nextCursor: page.nextCursor,
    };
  }
}
