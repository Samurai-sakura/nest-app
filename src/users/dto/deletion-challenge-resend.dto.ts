import { ApiProperty } from "@nestjs/swagger";
import { IsUUID } from "class-validator";

export class DeletionChallengeResendDto {
  @ApiProperty({
    format: "uuid",
    description:
      "challengeId из ответа deletion-challenge; способ и адрес при resend не меняются",
  })
  @IsUUID()
  challengeId: string;
}
