import { ApiProperty } from "@nestjs/swagger";
import { UserProfileResponse } from "./user-profile.dto";

export class UserListResponse {
  @ApiProperty({
    type: [UserProfileResponse],
    description:
      "От 0 до limit канонических профилей из семи полей; email полный, без маскирования",
  })
  items: UserProfileResponse[];

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      "Непрозрачный cursor следующей страницы; null означает конец обхода. Действует 15 минут с первой страницы и только с теми же параметрами",
  })
  nextCursor: string | null;
}
