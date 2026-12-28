import { Injectable, Logger } from "@nestjs/common";
import { randomUUID } from "crypto";
import type { TransformationErrorCode } from "../converters/converter";
import { ConverterRegistry } from "../converters/converter-registry.service";
import type { TransformationType } from "../entities/transformation.entity";
import { ConverterRunner, RunLimits } from "./converter-runner.service";
import { TempAreaService } from "./temp-area.service";
import { TransformationAttempt, TransformationHistoryService } from "./transformation-history.service";

export const UNKNOWN_FORMAT = "unknown";
const FORMAT_PATTERN = /^[a-z0-9][a-z0-9.+-]{0,19}$/;

export function historyFormat(value: string | null): string {
  return value !== null && FORMAT_PATTERN.test(value) ? value : UNKNOWN_FORMAT;
}

export interface TransformationRequest<P = unknown> {
  userId: string;
  type: TransformationType;
  inputPath: string;
  inputSize: number;
  sourceFormat: string | null;
  targetFormat: string;
  params: P;
  limits: RunLimits;
}

export interface RejectedRequest {
  userId: string;
  type: TransformationType;
  inputPath?: string;
  inputSize: number;
  sourceFormat: string | null;
  targetFormat: string | null;
  code: TransformationErrorCode;
  startedAt: Date;
}

export interface TransformedFile {
  path: string;
  contentType: string;
  extension: string;
  size: number;
}

export type TransformationOutcome =
  | { status: "success"; transformationId: string; file: TransformedFile }
  | { status: "error"; transformationId: string; code: TransformationErrorCode };

type Result =
  | { status: "ok"; file: TransformedFile }
  | { status: "error"; code: TransformationErrorCode; outputPath?: string };

interface AttemptBase {
  userId: string;
  type: TransformationType;
  inputSize: number;
  sourceFormat: string | null;
  targetFormat: string | null;
  startedAt: Date;
  durationMs: number;
}

@Injectable()
export class TransformationService {
  private readonly logger = new Logger(TransformationService.name);

  constructor(
    private readonly registry: ConverterRegistry,
    private readonly runner: ConverterRunner,
    private readonly temp: TempAreaService,
    private readonly history: TransformationHistoryService,
  ) {}

  public async run<P>(request: TransformationRequest<P>): Promise<TransformationOutcome> {
    const startedAt = new Date();
    const started = performance.now();
    try {
      const result = await this.execute(request);
      return await this.finish(
        { ...request, startedAt, durationMs: Math.round(performance.now() - started) },
        result,
      );
    } finally {
      await this.temp.remove(request.inputPath);
    }
  }

  public async reject(request: RejectedRequest): Promise<TransformationOutcome> {
    try {
      return await this.finish(
        { ...request, durationMs: Date.now() - request.startedAt.getTime() },
        { status: "error", code: request.code },
      );
    } finally {
      if (request.inputPath) {
        await this.temp.remove(request.inputPath);
      }
    }
  }

  private async execute<P>(request: TransformationRequest<P>): Promise<Result> {
    if (!(await this.temp.ready())) {
      return { status: "error", code: "temp_unavailable" };
    }
    const converter = request.sourceFormat
      ? this.registry.find(request.type, request.sourceFormat, request.targetFormat)
      : undefined;
    if (!converter) {
      return { status: "error", code: "unsupported_format" };
    }

    const outputPath = this.temp.allocate();
    const result = await this.runner.run<unknown>({
      converter,
      inputPath: request.inputPath,
      outputPath,
      params: request.params,
      limits: request.limits,
    });
    if (result.status === "error") {
      return { status: "error", code: result.code, outputPath };
    }
    return {
      status: "ok",
      file: {
        path: outputPath,
        contentType: result.contentType,
        extension: result.extension,
        size: result.size,
      },
    };
  }

  private async finish(base: AttemptBase, result: Result): Promise<TransformationOutcome> {
    const durationMs = Math.max(0, base.durationMs);
    const attempt: TransformationAttempt = {
      id: randomUUID(),
      userId: base.userId,
      type: base.type,
      sourceFormat: historyFormat(base.sourceFormat),
      targetFormat: historyFormat(base.targetFormat),
      status: result.status === "ok" ? "success" : "error",
      inputSize: base.inputSize,
      outputSize: result.status === "ok" ? result.file.size : null,
      durationMs,
      errorCode: result.status === "ok" ? null : result.code,
      createdAt: base.startedAt,
      completedAt: new Date(base.startedAt.getTime() + durationMs),
    };

    const recorded = await this.history.record(attempt);
    let outcome: TransformationOutcome;
    if (recorded === "unavailable") {
      outcome = { status: "error", transformationId: attempt.id, code: "history_unavailable" };
    } else if (result.status === "ok") {
      outcome = { status: "success", transformationId: attempt.id, file: result.file };
    } else {
      outcome = { status: "error", transformationId: attempt.id, code: result.code };
    }

    const outputPath = result.status === "ok" ? result.file.path : result.outputPath;
    if (outcome.status === "error" && outputPath) {
      await this.temp.remove(outputPath);
    }

    this.audit(attempt, outcome);
    return outcome;
  }

  private audit(attempt: TransformationAttempt, outcome: TransformationOutcome) {
    const fields = [
      `transformationId=${attempt.id}`,
      `userId=${attempt.userId}`,
      `type=${attempt.type}`,
      `source=${attempt.sourceFormat}`,
      `target=${attempt.targetFormat}`,
      `inputSize=${attempt.inputSize}`,
      `outputSize=${attempt.outputSize ?? "-"}`,
      `durationMs=${attempt.durationMs}`,
      `result=${outcome.status}`,
      ...(outcome.status === "error" ? [`errorCode=${outcome.code}`] : []),
    ].join(" ");
    if (outcome.status === "success") {
      this.logger.log(`Transformation completed ${fields}`);
    } else {
      this.logger.warn(`Transformation failed ${fields}`);
    }
  }
}
