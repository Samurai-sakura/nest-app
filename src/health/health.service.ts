import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectDataSource } from "@nestjs/typeorm";
import { DataSource } from "typeorm";
import { RbacPolicyService } from "../access-control/rbac/services/rbac-policy.service";
import { RouteConfigurationService } from "../access-control/authorization/services/route-configuration.service";
import { DeletionEraserRegistry } from "../users/services/deletion-eraser-registry.service";
import { PROFILE_PHOTO_ERASER } from "../users/services/profile-photo-eraser.service";
import { TRANSFORMATIONS_ERASER } from "../transformations/services/transformations-eraser.service";
import { parseCursorKeyRing } from "../users/helpers/user-list-cursor";
import { TransformationsReadinessService } from "../transformations/services/transformations-readiness.service";

const JWT_KEYS = ["JWT_ACCESS_SECRET", "JWT_REFRESH_SECRET"];
const MIN_DELETION_KEY_BYTES = 32;
// модули, которые хранят пользовательские данные и обязаны зарегистрировать eraser
const REQUIRED_ERASERS = [PROFILE_PHOTO_ERASER, TRANSFORMATIONS_ERASER];

export type ReadinessCheck =
  | "database"
  | "rbac_snapshot"
  | "route_configuration"
  | "jwt_keys"
  | "user_deletion"
  | "user_list_cursor"
  | "transformations";

@Injectable()
export class HealthService {
  private readonly logger = new Logger(HealthService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly rbac: RbacPolicyService,
    private readonly routes: RouteConfigurationService,
    private readonly config: ConfigService,
    private readonly erasers: DeletionEraserRegistry,
    private readonly transformations: TransformationsReadinessService,
  ) {}

  public async failedChecks(): Promise<ReadinessCheck[]> {
    const checks: Record<ReadinessCheck, boolean> = {
      database: await this.databaseReachable(),
      rbac_snapshot: await this.rbac.checkReady(),
      route_configuration: this.routes.ready,
      jwt_keys: JWT_KEYS.every((key) => Boolean(this.config.get<string>(key))),
      user_deletion: this.userDeletionReady(),
      user_list_cursor: this.userListCursorReady(),
      transformations: await this.transformations.checkReady(),
    };
    const failed = (Object.keys(checks) as ReadinessCheck[]).filter((name) => !checks[name]);
    if (failed.length > 0) {
      this.logger.warn(`Readiness failed checks=${failed.join(",")}`);
    }
    return failed;
  }

  private userDeletionReady() {
    const key = this.config.get<string>("DELETION_CHALLENGE_HMAC_KEY") ?? "";
    return (
      Buffer.byteLength(key) >= MIN_DELETION_KEY_BYTES &&
      REQUIRED_ERASERS.every((name) => this.erasers.has(name))
    );
  }

  private userListCursorReady() {
    const result = parseCursorKeyRing(
      this.config.get<string>("USER_LIST_CURSOR_HMAC_KEYS"),
      this.config.get<string>("USER_LIST_CURSOR_ACTIVE_KEY_ID"),
    );
    if (!result.ok) {
      this.logger.warn(`Readiness user_list_cursor failed reason=${result.reason}`);
    }
    return result.ok;
  }

  private async databaseReachable() {
    try {
      await this.dataSource.query("SELECT 1");
      return true;
    } catch (error) {
      this.logger.error(`Readiness database check failed: ${(error as Error).message}`);
      return false;
    }
  }
}
