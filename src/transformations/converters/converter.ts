import type { Readable, Writable } from "stream";
import type { TransformationType } from "../entities/transformation.entity";

export const CONVERTER_ERROR_CODES = [
  "invalid_input",
  "output_too_large",
  "dependency_unavailable",
] as const;

export type ConverterErrorCode = (typeof CONVERTER_ERROR_CODES)[number];

export type TransformationErrorCode =
  | ConverterErrorCode
  | "missing_file"
  | "invalid_params"
  | "input_too_large"
  | "unsupported_format"
  | "timeout"
  | "temp_unavailable"
  | "history_unavailable";

export type ConvertResult =
  | { status: "ok"; contentType: string; extension: string; size: number }
  | { status: "error"; code: ConverterErrorCode };

export interface ConvertContext<P = unknown> {
  params: P;
  maxOutputBytes: number;
  signal: AbortSignal;
}

export interface Converter<P = unknown> {
  readonly type: TransformationType;
  readonly source: string;
  readonly target: string;
  convert(input: Readable, output: Writable, context: ConvertContext<P>): Promise<ConvertResult>;
}
