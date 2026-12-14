import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { User } from "./entities/user.entity";
import { EmailChangeChallenge } from "./entities/email-change-challenge.entity";
import { DeletionChallenge } from "./entities/deletion-challenge.entity";
import { DeletionJob } from "./entities/deletion-job.entity";
import { UsersController } from "./controllers/users.controller";
import { AdminUsersController } from "./controllers/admin-users.controller";
import { UsersService } from "./services/users.service";
import { ProfileReadLimiter } from "./services/profile-read-limiter.service";
import { ProfileUpdateLimiter } from "./services/profile-update-limiter.service";
import { AuthorizationModule } from "../access-control/authorization/authorization.module";
import { StorageModule } from "../storage/storage.module";
import { MailModule } from "../mail/mail.module";
import { EmailChangeSendLimiter } from "./services/email-change-send-limiter.service";
import { EmailChangeService } from "./services/email-change.service";
import { DeletionEraserRegistry } from "./services/deletion-eraser-registry.service";
import { ProfilePhotoEraser } from "./services/profile-photo-eraser.service";
import { DeletionWorker } from "./services/deletion.worker";
import { DeletionSendLimiter } from "./services/deletion-send-limiter.service";
import { DeletionChallengeService } from "./services/deletion-challenge.service";
import { UserListService } from "./services/user-list.service";
import { UserListLimiter } from "./services/user-list-limiter.service";

@Module({
  imports: [
    TypeOrmModule.forFeature([User, EmailChangeChallenge, DeletionChallenge, DeletionJob]),
    AuthorizationModule,
    StorageModule,
    MailModule,
  ],
  controllers: [UsersController, AdminUsersController],
  providers: [
    UsersService,
    ProfileReadLimiter,
    ProfileUpdateLimiter,
    EmailChangeSendLimiter,
    EmailChangeService,
    DeletionEraserRegistry,
    ProfilePhotoEraser,
    DeletionWorker,
    DeletionSendLimiter,
    DeletionChallengeService,
    UserListService,
    UserListLimiter,
  ],
  exports: [DeletionEraserRegistry],
})
export class UsersModule {}