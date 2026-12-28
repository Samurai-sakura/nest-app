import { Module } from "@nestjs/common";
import { AuthorizationModule } from "../access-control/authorization/authorization.module";
import { RbacModule } from "../access-control/rbac/rbac.module";
import { UsersModule } from "../users/users.module";
import { TransformationsModule } from "../transformations/transformations.module";
import { HealthController } from "./health.controller";
import { HealthService } from "./health.service";

@Module({
  imports: [AuthorizationModule, RbacModule, UsersModule, TransformationsModule],
  controllers: [HealthController],
  providers: [HealthService],
})
export class HealthModule {}
