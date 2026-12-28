import { ApiProperty } from "@nestjs/swagger";
import type { Transformation } from "../entities/transformation.entity";

export class TransformationHistoryItem {
  @ApiProperty({ format: "uuid" })
  id: string;

  @ApiProperty({ enum: ["file", "image"] })
  type: "file" | "image";

  @ApiProperty({
    example: "csv",
    description:
      "Определённый сервером исходный формат; unknown, если не определён",
  })
  sourceFormat: string;

  @ApiProperty({
    example: "json",
    description:
      "Выбранный целевой формат; unknown, если не передан или невалиден",
  })
  targetFormat: string;

  @ApiProperty({ enum: ["success", "error"] })
  status: "success" | "error";

  @ApiProperty({ example: 2048, description: "Размер входного файла в байтах" })
  inputSize: number;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 4096,
    description: "Размер результата при успехе",
  })
  outputSize: number | null;

  @ApiProperty({
    example: 37,
    description: "Длительность обработки в миллисекундах",
  })
  durationMs: number;

  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description:
      "Безопасный код ошибки: missing_file, invalid_params, invalid_input, input_too_large, output_too_large, unsupported_format, timeout, dependency_unavailable, temp_unavailable",
  })
  errorCode: string | null;

  @ApiProperty({ format: "date-time", description: "Начало попытки, UTC" })
  createdAt: string;

  @ApiProperty({ format: "date-time", description: "Завершение попытки, UTC" })
  completedAt: string;
}

export class TransformationHistoryResponse {
  @ApiProperty({
    type: [TransformationHistoryItem],
    description: "От 0 до limit попыток, сначала новые",
  })
  items: TransformationHistoryItem[];

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      "Непрозрачный cursor следующей страницы; null означает конец истории",
  })
  nextCursor: string | null;
}

export function toHistoryItem(row: Transformation): TransformationHistoryItem {
  return {
    id: row.id,
    type: row.type,
    sourceFormat: row.sourceFormat,
    targetFormat: row.targetFormat,
    status: row.status,
    inputSize: row.inputSize,
    outputSize: row.outputSize,
    durationMs: row.durationMs,
    errorCode: row.errorCode,
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt.toISOString(),
  };
}
