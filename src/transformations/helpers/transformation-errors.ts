import { HttpException, HttpStatus } from "@nestjs/common";
import type { TransformationErrorCode } from "../converters/converter";

const ERRORS: Record<TransformationErrorCode, { status: HttpStatus; message: string }> = {
  missing_file: {
    status: HttpStatus.BAD_REQUEST,
    message: "Exactly one file is required",
  },
  invalid_params: {
    status: HttpStatus.BAD_REQUEST,
    message: "Transformation parameters are invalid",
  },
  invalid_input: {
    status: HttpStatus.BAD_REQUEST,
    message: "File content could not be processed",
  },
  input_too_large: {
    status: HttpStatus.PAYLOAD_TOO_LARGE,
    message: "File exceeds the size limit",
  },
  output_too_large: {
    status: HttpStatus.PAYLOAD_TOO_LARGE,
    message: "Result exceeds the size limit",
  },
  unsupported_format: {
    status: HttpStatus.UNSUPPORTED_MEDIA_TYPE,
    message: "Format or direction is not supported",
  },
  timeout: {
    status: HttpStatus.GATEWAY_TIMEOUT,
    message: "Transformation did not finish in time",
  },
  dependency_unavailable: {
    status: HttpStatus.SERVICE_UNAVAILABLE,
    message: "Transformation is temporarily unavailable",
  },
  temp_unavailable: {
    status: HttpStatus.SERVICE_UNAVAILABLE,
    message: "Transformation is temporarily unavailable",
  },
  history_unavailable: {
    status: HttpStatus.SERVICE_UNAVAILABLE,
    message: "Transformation is temporarily unavailable",
  },
};

export function transformationStatus(code: TransformationErrorCode): HttpStatus {
  return ERRORS[code].status;
}

export function transformationError(code: TransformationErrorCode): HttpException {
  const { status, message } = ERRORS[code];
  return new HttpException({ statusCode: status, code, message }, status);
}
