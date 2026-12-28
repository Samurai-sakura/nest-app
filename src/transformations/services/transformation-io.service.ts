import { Injectable, Logger } from "@nestjs/common";
import type { Request, Response } from "express";
import { open } from "fs/promises";
import multer from "multer";
import { basename } from "path";
import { pipeline } from "stream/promises";
import type { TransformationErrorCode } from "../converters/converter";
import { transformationError } from "../helpers/transformation-errors";
import type { TransformedFile } from "./transformation.service";
import { TempAreaService } from "./temp-area.service";

export const FILE_FIELD = "file";
export const TRANSFORMATION_ID_HEADER = "X-Transformation-Id";
const MAX_FIELD_BYTES = 1_024;

export interface ReceiveOptions {
  maxInputBytes: number;
  fields: readonly string[];
}

export interface ReceivedFile {
  path: string;
  size: number;
  mimetype: string;
}

export type ReceiveResult =
  | { status: "ok"; file: ReceivedFile; fields: Record<string, string> }
  | {
      status: "error";
      code: TransformationErrorCode;
      inputPath?: string;
      inputSize: number;
      fields: Record<string, string>;
    };

const MULTER_CODES: Record<string, TransformationErrorCode> = {
  LIMIT_FILE_SIZE: "input_too_large",
  LIMIT_FILE_COUNT: "invalid_params",
  LIMIT_UNEXPECTED_FILE: "invalid_params",
  LIMIT_PART_COUNT: "invalid_params",
  LIMIT_FIELD_COUNT: "invalid_params",
  LIMIT_FIELD_KEY: "invalid_params",
  LIMIT_FIELD_VALUE: "invalid_params",
};

@Injectable()
export class TransformationIoService {
  private readonly logger = new Logger(TransformationIoService.name);

  constructor(private readonly temp: TempAreaService) {}

  public async receive(req: Request, res: Response, options: ReceiveOptions): Promise<ReceiveResult> {
    if (!(await this.temp.ready())) {
      return { status: "error", code: "temp_unavailable", inputSize: 0, fields: {} };
    }

    const upload = multer({
      storage: multer.diskStorage({
        destination: this.temp.directory,
        filename: (_req, _file, callback) => callback(null, basename(this.temp.allocate())),
      }),
      limits: {
        fileSize: options.maxInputBytes,
        files: 1,
        fields: options.fields.length,
        parts: options.fields.length + 1,
        fieldSize: MAX_FIELD_BYTES,
      },
    }).single(FILE_FIELD);

    const error = await new Promise<unknown>((resolve) => upload(req, res, resolve));
    const file = req.file;
    const fields = this.readFields(req.body, options.fields);

    if (error) {
      if (file?.path) await this.temp.remove(file.path);
      return { status: "error", code: this.codeOf(error), inputSize: 0, fields: fields ?? {} };
    }
    if (!file) {
      return { status: "error", code: "missing_file", inputSize: 0, fields: fields ?? {} };
    }
    if (!fields) {
      return {
        status: "error",
        code: "invalid_params",
        inputPath: file.path,
        inputSize: file.size,
        fields: {},
      };
    }
    return {
      status: "ok",
      file: { path: file.path, size: file.size, mimetype: file.mimetype },
      fields,
    };
  }

  public async send(
    res: Response,
    transformationId: string,
    file: TransformedFile,
  ): Promise<void> {
    try {
      res.status(200);
      res.setHeader("Content-Type", file.contentType);
      res.setHeader("Content-Length", String(file.size));
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${transformationId}.${file.extension}"`,
      );
      res.setHeader(TRANSFORMATION_ID_HEADER, transformationId);
      res.setHeader("X-Content-Type-Options", "nosniff");
      const handle = await open(file.path, "r");
      await pipeline(handle.createReadStream(), res);
    } catch (error) {
      this.logger.warn(
        `Transformation result delivery interrupted transformationId=${transformationId} code=${
          (error as { code?: string }).code ?? "unknown"
        }`,
      );
      if (res.headersSent) {
        res.destroy();
      } else {
        const exception = transformationError("temp_unavailable");
        for (const header of ["Content-Type", "Content-Length", "Content-Disposition", "X-Content-Type-Options"]) {
          res.removeHeader(header);
        }
        res.status(exception.getStatus()).json(exception.getResponse());
      }
    } finally {
      await this.temp.remove(file.path);
    }
  }

  private readFields(body: unknown, allowed: readonly string[]): Record<string, string> | null {
    if (body === undefined || body === null) return {};
    if (typeof body !== "object") return null;
    const fields: Record<string, string> = {};
    for (const [key, value] of Object.entries(body)) {
      if (!allowed.includes(key) || typeof value !== "string") return null;
      fields[key] = value;
    }
    return fields;
  }

  private codeOf(error: unknown): TransformationErrorCode {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && MULTER_CODES[code]) {
      return MULTER_CODES[code];
    }
    if (typeof code === "string" && typeof (error as { syscall?: unknown }).syscall === "string") {
      this.logger.error(`Transformation upload temp io failed code=${code}`);
      return "temp_unavailable";
    }
    return "invalid_input";
  }
}
