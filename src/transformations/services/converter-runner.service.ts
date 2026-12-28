import { Injectable, Logger } from "@nestjs/common";
import { createReadStream, createWriteStream, ReadStream } from "fs";
import { Transform, TransformCallback } from "stream";
import { pipeline } from "stream/promises";
import type { Converter, ConverterErrorCode } from "../converters/converter";

export interface RunLimits {
  timeoutMs: number;
  maxOutputBytes: number;
}

export interface RunRequest<P = unknown> {
  converter: Converter<P>;
  inputPath: string;
  outputPath: string;
  params: P;
  limits: RunLimits;
}

export type RunErrorCode = ConverterErrorCode | "timeout" | "temp_unavailable";

export type RunResult =
  | { status: "ok"; contentType: string; extension: string; size: number }
  | { status: "error"; code: RunErrorCode };

class OutputLimitExceeded extends Error {}

class OutputLimiter extends Transform {
  public bytes = 0;
  public exceeded = false;

  constructor(private readonly maxBytes: number) {
    super();
  }

  public _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
    this.bytes += chunk.length;
    if (this.bytes > this.maxBytes) {
      this.exceeded = true;
      callback(new OutputLimitExceeded());
      return;
    }
    callback(null, chunk);
  }
}

@Injectable()
export class ConverterRunner {
  private readonly logger = new Logger(ConverterRunner.name);

  public async run<P>(request: RunRequest<P>): Promise<RunResult> {
    const controller = new AbortController();
    const input = createReadStream(request.inputPath);
    const limiter = new OutputLimiter(request.limits.maxOutputBytes);
    const written = pipeline(limiter, createWriteStream(request.outputPath, { flags: "wx" }));
    written.catch(() => undefined);

    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<RunResult>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve({ status: "error", code: "timeout" });
      }, request.limits.timeoutMs);
    });

    try {
      return await Promise.race([
        this.execute(request, input, limiter, written, controller.signal),
        timedOut,
      ]);
    } finally {
      clearTimeout(timer);
      input.destroy();
      if (!limiter.writableFinished) {
        limiter.destroy();
      }
      await written.catch(() => undefined);
    }
  }

  private async execute<P>(
    request: RunRequest<P>,
    input: ReadStream,
    limiter: OutputLimiter,
    written: Promise<void>,
    signal: AbortSignal,
  ): Promise<RunResult> {
    const { converter } = request;
    let result;
    try {
      result = await converter.convert(input, limiter, {
        params: request.params,
        maxOutputBytes: request.limits.maxOutputBytes,
        signal,
      });
    } catch (error) {
      return this.failure(converter, error, limiter);
    }

    if (limiter.exceeded) {
      return { status: "error", code: "output_too_large" };
    }
    if (result.status === "error") {
      return result;
    }

    if (!limiter.writableEnded) {
      limiter.end();
    }
    try {
      await written;
    } catch (error) {
      return this.failure(converter, error, limiter);
    }
    if (limiter.exceeded) {
      return { status: "error", code: "output_too_large" };
    }

    return {
      status: "ok",
      contentType: result.contentType,
      extension: result.extension,
      size: limiter.bytes,
    };
  }

  private failure(converter: Converter<unknown>, error: unknown, limiter: OutputLimiter): RunResult {
    if (limiter.exceeded || error instanceof OutputLimitExceeded) {
      return { status: "error", code: "output_too_large" };
    }
    const direction = `${converter.type}:${converter.source}->${converter.target}`;
    if (isSystemError(error)) {
      this.logger.error(`Converter temp io failed direction=${direction} code=${error.code}`);
      return { status: "error", code: "temp_unavailable" };
    }
    this.logger.warn(
      `Converter failed direction=${direction} error=${(error as Error)?.name ?? "unknown"}`,
    );
    return { status: "error", code: "invalid_input" };
  }
}

function isSystemError(error: unknown): error is { code: string; syscall: string } {
  return (
    typeof error === "object" &&
    error !== null &&
    typeof (error as { syscall?: unknown }).syscall === "string" &&
    typeof (error as { code?: unknown }).code === "string"
  );
}
