import { ApiProperty } from "@nestjs/swagger";
import type { DeletionJobStatus } from "../entities/deletion-job.entity";

export class DeletionStatusDTO {
  @ApiProperty({
    pattern: "^[0-9a-f]{32}$",
    example: "9f86d081884c7d659a2feaa0c55ad015",
    description: "Идентификатор задания удаления",
  })
  jobId: string;

  @ApiProperty({
    enum: ["queued", "running", "succeeded", "failed"],
    example: "running",
    description: "Текущий статус задания; failed не означает отката, пользователь остаётся deleting",
  })
  status: DeletionJobStatus;

  @ApiProperty({ format: "date-time", description: "Время принятия удаления" })
  createdAt: Date;

  @ApiProperty({ format: "date-time", description: "Время последнего изменения задания" })
  updatedAt: Date;

  @ApiProperty({
    format: "date-time",
    nullable: true,
    type: String,
    description: "Время успешного завершения; задано только для succeeded",
  })
  finishedAt: Date | null;
}
