import { HttpStatus } from "@nestjs/common";
import type { TransformationErrorCode } from "../converters/converter";
import { transformationError, transformationStatus } from "./transformation-errors";

describe("transformation errors", () => {
  it.each<[TransformationErrorCode, HttpStatus]>([
    ["missing_file", HttpStatus.BAD_REQUEST],
    ["invalid_params", HttpStatus.BAD_REQUEST],
    ["invalid_input", HttpStatus.BAD_REQUEST],
    ["input_too_large", HttpStatus.PAYLOAD_TOO_LARGE],
    ["output_too_large", HttpStatus.PAYLOAD_TOO_LARGE],
    ["unsupported_format", HttpStatus.UNSUPPORTED_MEDIA_TYPE],
    ["timeout", HttpStatus.GATEWAY_TIMEOUT],
    ["dependency_unavailable", HttpStatus.SERVICE_UNAVAILABLE],
    ["temp_unavailable", HttpStatus.SERVICE_UNAVAILABLE],
    ["history_unavailable", HttpStatus.SERVICE_UNAVAILABLE],
  ])("maps %s to %i", (code, status) => {
    const exception = transformationError(code);

    expect(transformationStatus(code)).toBe(status);
    expect(exception.getStatus()).toBe(status);
    expect(exception.getResponse()).toEqual({
      statusCode: status,
      code,
      message: expect.any(String),
    });
  });

  it("uses one generic message for all unavailability reasons", () => {
    const messages = (["dependency_unavailable", "temp_unavailable", "history_unavailable"] as const).map(
      (code) => (transformationError(code).getResponse() as { message: string }).message,
    );

    expect(new Set(messages).size).toBe(1);
  });
});
