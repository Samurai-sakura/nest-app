import { IsNull } from "typeorm";
import { UserRole } from "../../access-control/rbac/entities/user-role.entity";
import { LoginChallenge } from "../../identity/authentication/entities/login-challenge.entity";
import { RegistrationConfirmation } from "../../identity/registration/entities/registration-confirmation.entity";
import { DeletionChallenge } from "../entities/deletion-challenge.entity";
import { DeletionJob } from "../entities/deletion-job.entity";
import { EmailChangeChallenge } from "../entities/email-change-challenge.entity";
import { User } from "../entities/user.entity";
import { acceptDeletion, generateTombstoneEmail } from "./deletion-acceptance";

const jobId = "0123456789abcdef0123456789abcdef";
const TOMBSTONE = /^deleted\.[0-9a-f]{32}@example\.invalid$/;

describe("acceptDeletion", () => {
  let managerExists: boolean;
  let manager: {
    insert: jest.Mock;
    update: jest.Mock;
    delete: jest.Mock;
    query: jest.Mock;
  };

  beforeEach(() => {
    managerExists = true;
    manager = {
      insert: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
      query: jest.fn(async () => [{ exists: managerExists }]),
    };
  });

  it("creates a queued job with a random tombstone, sets deleting and drops roles", async () => {
    await acceptDeletion(manager as any, "user-1", jobId);

    expect(manager.insert).toHaveBeenCalledWith(DeletionJob, {
      id: jobId,
      userId: "user-1",
      tombstoneEmail: expect.stringMatching(TOMBSTONE),
    });
    expect(manager.update).toHaveBeenCalledWith(
      User,
      { id: "user-1" },
      { status: "deleting", updatedAt: expect.any(Date) },
    );
    expect(manager.delete).toHaveBeenCalledWith(UserRole, { userId: "user-1" });
  });

  it("consumes only challenges that are still open, keeping a confirmed one intact", async () => {
    await acceptDeletion(manager as any, "user-1", jobId);

    for (const entity of [LoginChallenge, EmailChangeChallenge, DeletionChallenge]) {
      expect(manager.update).toHaveBeenCalledWith(
        entity,
        { userId: "user-1", consumedAt: IsNull() },
        { consumedAt: expect.any(Date), consumedReason: "user_inactive" },
      );
    }
    expect(manager.update).toHaveBeenCalledWith(
      RegistrationConfirmation,
      { userId: "user-1", consumedAt: IsNull() },
      { consumedAt: expect.any(Date) },
    );
  });

  it("rejects removing the last active rbac@manage holder before consuming challenges", async () => {
    managerExists = false;

    await expect(acceptDeletion(manager as any, "user-1", jobId)).rejects.toMatchObject({
      status: 409,
    });
    expect(manager.update).not.toHaveBeenCalledWith(
      DeletionChallenge,
      expect.anything(),
      expect.anything(),
    );
  });

  it("generates a fresh tombstone that is not derived from any input", () => {
    const first = generateTombstoneEmail();
    expect(first).toMatch(TOMBSTONE);
    expect(generateTombstoneEmail()).not.toBe(first);
  });
});
