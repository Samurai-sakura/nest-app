import { existsSync } from "fs";
import { DataSource } from "typeorm";
import { User } from "../users/entities/user.entity";
import { EmailChangeChallenge } from "../users/entities/email-change-challenge.entity";
import { DeletionChallenge } from "../users/entities/deletion-challenge.entity";
import { DeletionJob } from "../users/entities/deletion-job.entity";
import { StorageCleanupJob } from "../storage/entities/storage-cleanup-job.entity";
import { RegistrationConfirmation } from "../identity/registration/entities/registration-confirmation.entity";
import { LoginChallenge } from "../identity/authentication/entities/login-challenge.entity";
import {
  CreateAuthTablesMigration,
} from "./migrations/create-auth-tables.migration";
import { CreateLoginChallengesMigration } from "./migrations/create-login-challenges.migration";
import { CreateRbacTablesMigration } from "./migrations/create-rbac-tables.migration";
import { AddUserProfileColumnsMigration } from "./migrations/add-user-profile-columns.migration";
import { CreateEmailChangeChallengesMigration } from "./migrations/create-email-change-challenges.migration";
import { CreateStorageCleanupJobsMigration } from "./migrations/create-storage-cleanup-jobs.migration";
import { CreateDeletionTablesMigration } from "./migrations/create-deletion-tables.migration";
import { AddUserDeletionConstraintsMigration } from "./migrations/add-user-deletion-constraints.migration";
import { AddUserListIndexesMigration } from "./migrations/add-user-list-indexes.migration";
import { CreateTransformationsMigration } from "./migrations/create-transformations.migration";
import { Role } from "../access-control/rbac/entities/role.entity";
import { Permission } from "../access-control/rbac/entities/permission.entity";
import { PermissionAction } from "../access-control/rbac/entities/permission-action.entity";
import { Grant } from "../access-control/rbac/entities/grant.entity";
import { GrantAction } from "../access-control/rbac/entities/grant-action.entity";
import { UserRole } from "../access-control/rbac/entities/user-role.entity";
import { RbacPolicyState } from "../access-control/rbac/entities/rbac-policy-state.entity";
import { Transformation } from "../transformations/entities/transformation.entity";

if (existsSync(".env")) {
  process.loadEnvFile(".env");
}

export default new DataSource({
  type: "postgres",
  host: process.env.DB_HOST,
  port: Number(process.env.POSTGRES_PORT),
  username: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
  database: process.env.POSTGRES_DB,
  entities: [
    User,
    RegistrationConfirmation,
    LoginChallenge,
    Role,
    Permission,
    PermissionAction,
    Grant,
    GrantAction,
    UserRole,
    RbacPolicyState,
    EmailChangeChallenge,
    StorageCleanupJob,
    DeletionChallenge,
    DeletionJob,
    Transformation,
  ],
  migrations: [
    CreateAuthTablesMigration,
    CreateLoginChallengesMigration,
    CreateRbacTablesMigration,
    AddUserProfileColumnsMigration,
    CreateEmailChangeChallengesMigration,
    CreateStorageCleanupJobsMigration,
    CreateDeletionTablesMigration,
    AddUserDeletionConstraintsMigration,
    AddUserListIndexesMigration,
    CreateTransformationsMigration,
  ],
});
