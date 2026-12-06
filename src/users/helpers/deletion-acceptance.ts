import { randomBytes } from "crypto";
import { EntityManager, IsNull } from "typeorm";
import { ensureActiveManager } from "../../access-control/rbac/helpers/policy-lock";
import { UserRole } from "../../access-control/rbac/entities/user-role.entity";
import { LoginChallenge } from "../../identity/authentication/entities/login-challenge.entity";
import { RegistrationConfirmation } from "../../identity/registration/entities/registration-confirmation.entity";
import { DeletionChallenge } from "../entities/deletion-challenge.entity";
import { DeletionJob } from "../entities/deletion-job.entity";
import { EmailChangeChallenge } from "../entities/email-change-challenge.entity";
import { User } from "../entities/user.entity";

export function generateTombstoneEmail() {
  return `deleted.${randomBytes(16).toString("hex")}@example.invalid`;
}

export async function acceptDeletion(
  manager: EntityManager,
  userId: string,
  jobId: string,
): Promise<void> {
  const now = new Date();

  await manager.insert(DeletionJob, {
    id: jobId,
    userId,
    tombstoneEmail: generateTombstoneEmail(),
  });
  await manager.update(
    User,
    { id: userId },
    { status: "deleting", updatedAt: now },
  );
  await manager.delete(UserRole, { userId });
  await ensureActiveManager(manager);

  for (const entity of [LoginChallenge, EmailChangeChallenge, DeletionChallenge]) {
    await manager.update(
      entity,
      { userId, consumedAt: IsNull() },
      { consumedAt: now, consumedReason: "user_inactive" },
    );
  }
  await manager.update(
    RegistrationConfirmation,
    { userId, consumedAt: IsNull() },
    { consumedAt: now },
  );
}
