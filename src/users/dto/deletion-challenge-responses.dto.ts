import { ApiProperty } from "@nestjs/swagger";

export class DeletionChallengeResponse {
  @ApiProperty({ example: true })
  confirmationRequired: true;

  @ApiProperty({
    enum: ["otp", "magic_link"],
    example: "otp",
    description: "Способ выбирает сервер из DELETION_CONFIRMATION_METHOD",
  })
  method: "otp" | "magic_link";

  @ApiProperty({
    format: "uuid",
    description: "Идентификатор challenge для resend и deletion-confirm",
  })
  challengeId: string;

  @ApiProperty({
    example: 600,
    description: "Срок действия кода или ссылки от последней отправки",
  })
  expiresInSeconds: number;

  @ApiProperty({ example: 60, description: "Через сколько секунд разрешён resend" })
  resendAfterSeconds: number;
}
