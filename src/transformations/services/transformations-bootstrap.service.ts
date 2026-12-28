import { Injectable, Logger, OnApplicationBootstrap } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";
import { DataSource, EntityManager } from "typeorm";
import { Grant } from "../../access-control/rbac/entities/grant.entity";
import { GrantAction } from "../../access-control/rbac/entities/grant-action.entity";
import { Permission } from "../../access-control/rbac/entities/permission.entity";
import { PermissionAction } from "../../access-control/rbac/entities/permission-action.entity";
import { Role } from "../../access-control/rbac/entities/role.entity";
import { ADMIN_ROLE, USER_ROLE } from "../../access-control/rbac/helpers/default-policy";
import { lockPolicy } from "../../access-control/rbac/helpers/policy-lock";

export const TRANSFORMATIONS_PERMISSION = "transformations";
export const TRANSFORMATIONS_ACTIONS = [
  "convert",
  "history",
  "history_any",
  "download",
  "download_any",
] as const;
export const USER_TRANSFORMATIONS_ACTIONS = ["convert", "history", "download"] as const;

export type BootstrapState = "installed" | "already_installed" | "missing_user_role" | "unavailable";

@Injectable()
export class TransformationsBootstrapService implements OnApplicationBootstrap {
  private readonly logger = new Logger(TransformationsBootstrapService.name);

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  public async onApplicationBootstrap() {
    await this.ensure();
  }

  public async checkReady(): Promise<boolean> {
    try {
      const manager = this.dataSource.manager;
      if (await manager.exists(Permission, { where: { name: TRANSFORMATIONS_PERMISSION } })) {
        return await this.userRoleExists(manager);
      }
    } catch (error) {
      this.logger.error(`Transformations readiness check failed code=${codeOf(error)}`);
      return false;
    }
    const state = await this.ensure();
    return state === "installed" || state === "already_installed";
  }

  public async ensure(): Promise<BootstrapState> {
    let state: BootstrapState;
    try {
      state = await this.dataSource.transaction((manager) => this.install(manager));
    } catch (error) {
      this.logger.error(`Transformations bootstrap failed code=${codeOf(error)}`);
      return "unavailable";
    }

    if (state === "missing_user_role") {
      this.logger.error(`Transformations bootstrap blocked reason=missing_role role=${USER_ROLE}`);
    } else if (state === "installed") {
      this.logger.log(
        `Transformations bootstrap completed permission=${TRANSFORMATIONS_PERMISSION} actions=${TRANSFORMATIONS_ACTIONS.join(",")}`,
      );
    }
    return state;
  }

  private async install(manager: EntityManager): Promise<BootstrapState> {
    await lockPolicy(manager);

    if (await manager.exists(Permission, { where: { name: TRANSFORMATIONS_PERMISSION } })) {
      return (await this.userRoleExists(manager)) ? "already_installed" : "missing_user_role";
    }
    const userRole = await manager.findOne(Role, { where: { name: USER_ROLE } });
    if (!userRole) {
      return "missing_user_role";
    }
    const adminRole = await manager.findOne(Role, { where: { name: ADMIN_ROLE } });

    const permission = await manager.save(
      manager.create(Permission, {
        name: TRANSFORMATIONS_PERMISSION,
        description: "Преобразование файлов, история и скачивание результатов",
      }),
    );
    const actions = await manager.save(
      TRANSFORMATIONS_ACTIONS.map((name) =>
        manager.create(PermissionAction, { permissionId: permission.id, name }),
      ),
    );
    const actionIds = new Map(actions.map((action) => [action.name, action.id]));

    const userGrant = await manager.save(
      manager.create(Grant, { roleId: userRole.id, permissionId: permission.id, allActions: false }),
    );
    await manager.insert(
      GrantAction,
      USER_TRANSFORMATIONS_ACTIONS.map((name) => ({
        grantId: userGrant.id,
        permissionActionId: actionIds.get(name)!,
      })),
    );

    if (adminRole) {
      await manager.save(
        manager.create(Grant, { roleId: adminRole.id, permissionId: permission.id, allActions: true }),
      );
    }
    return "installed";
  }

  private userRoleExists(manager: EntityManager) {
    return manager.exists(Role, { where: { name: USER_ROLE } });
  }
}

function codeOf(error: unknown) {
  const source = (error as { driverError?: unknown })?.driverError ?? error;
  return (source as { code?: string })?.code ?? "unknown";
}
