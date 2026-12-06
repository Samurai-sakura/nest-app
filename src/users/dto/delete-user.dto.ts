import { ApiProperty } from "@nestjs/swagger";
import type { DeletionJobStatus } from "../entities/deletion-job.entity";

export class DeleteUserDTO {
  @ApiProperty({
    pattern: "^[0-9a-f]{32}$",
    example: "9f86d081884c7d659a2feaa0c55ad015",
    description: "Идентификатор задания, равный Idempotency-Key первого принятого запроса",
  })
  jobId: string;

  @ApiProperty({
    enum: ["queued", "running", "succeeded", "failed"],
    example: "queued",
    description: "queued при первом принятии, иначе актуальный статус существующего задания",
  })
  status: DeletionJobStatus;

  @ApiProperty({
    example: "/users/3f1c0c9e-8a43-4d1e-9a52-0b6f3c2a7d10/deletion-status",
    description: "Путь status endpoint без квитанции в path или query",
  })
  statusUrl: string;
}
