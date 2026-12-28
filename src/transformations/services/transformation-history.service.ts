import { Injectable, Logger } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import type { TransformationErrorCode } from "../converters/converter";
import {
  Transformation,
  TransformationStatus,
  TransformationType,
} from "../entities/transformation.entity";
import { decodeHistoryCursor, encodeHistoryCursor } from "../helpers/history-cursor";

export interface TransformationAttempt {
  id: string;
  userId: string;
  type: TransformationType;
  sourceFormat: string;
  targetFormat: string;
  status: TransformationStatus;
  inputSize: number;
  outputSize: number | null;
  durationMs: number;
  errorCode: TransformationErrorCode | null;
  createdAt: Date;
  completedAt: Date;
}

export type RecordResult = "recorded" | "unavailable";

export type HistoryPage =
  | { status: "ok"; items: Transformation[]; nextCursor: string | null }
  | { status: "invalid_cursor" }
  | { status: "unavailable" };

@Injectable()
export class TransformationHistoryService {
  private readonly logger = new Logger(TransformationHistoryService.name);

  constructor(
    @InjectRepository(Transformation)
    private readonly repository: Repository<Transformation>,
  ) {}

  public async record(attempt: TransformationAttempt): Promise<RecordResult> {
    try {
      await this.repository.insert(attempt);
      return "recorded";
    } catch (error) {
      this.logger.error(
        `Transformation history write failed transformationId=${attempt.id} code=${codeOf(error)}`,
      );
      return "unavailable";
    }
  }

  public async listForUser(
    userId: string,
    limit: number,
    cursor?: string,
  ): Promise<HistoryPage> {
    const position = cursor === undefined ? null : decodeHistoryCursor(cursor);
    if (cursor !== undefined && !position) {
      return { status: "invalid_cursor" };
    }

    try {
      const query = this.repository
        .createQueryBuilder("t")
        .where("t.user_id = :userId", { userId })
        .orderBy("t.created_at", "DESC")
        .addOrderBy("t.id", "DESC")
        .limit(limit + 1);
      if (position) {
        query.andWhere("(t.created_at, t.id) < (:createdAt, :id)", position);
      }
      const rows = await query.getMany();

      const items = rows.slice(0, limit);
      const last = items[items.length - 1];
      return {
        status: "ok",
        items,
        nextCursor: rows.length > limit && last ? encodeHistoryCursor(last) : null,
      };
    } catch (error) {
      this.logger.error(`Transformation history read failed code=${codeOf(error)}`);
      return { status: "unavailable" };
    }
  }
}

function codeOf(error: unknown) {
  const source = (error as { driverError?: unknown })?.driverError ?? error;
  return (source as { code?: string })?.code ?? "unknown";
}
