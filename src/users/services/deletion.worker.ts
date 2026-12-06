import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectDataSource } from "@nestjs/typeorm";
import { Interval } from "@nestjs/schedule";
import { DataSource } from "typeorm";
import { DeletionJob } from "../entities/deletion-job.entity";
import { DeletionChallenge } from "../entities/deletion-challenge.entity";
import { EmailChangeChallenge } from "../entities/email-change-challenge.entity";
import { User } from "../entities/user.entity";
import { LoginChallenge } from "../../identity/authentication/entities/login-challenge.entity";
import { RegistrationConfirmation } from "../../identity/registration/entities/registration-confirmation.entity";
import { UserRole } from "../../access-control/rbac/entities/user-role.entity";
import { lockPolicy } from "../../access-control/rbac/helpers/policy-lock";
import type { EraseResult } from "../helpers/user-data-eraser";
import { DeletionEraserRegistry } from "./deletion-eraser-registry.service";

export const DELETION_MAX_ATTEMPTS = 5;
export const DELETION_RETRY_DELAY_MS = 60_000;
const DEFAULT_LEASE_SECONDS = 300;
const BATCH_SIZE = 10;

type Failure = Exclude<EraseResult, { status: "succeeded" }>;

interface ClaimedJob {
  id: string;
  userId: string;
  attempts: number;
  leaseUntil: Date;
}

@Injectable()
export class DeletionWorker {
  private readonly logger = new Logger(DeletionWorker.name);
  private running = false;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly registry: DeletionEraserRegistry,
    private readonly config: ConfigService,
  ) {}

  @Interval("user-deletion", 15_000)
  public async tick() {
    if (this.running) return;
    this.running = true;
    try {
      for (let i = 0; i < BATCH_SIZE && (await this.processNext()); i++);
    } catch {
      this.logger.error("User deletion tick failed reason=database");
    } finally {
      this.running = false;
    }
  }

  public async processNext(): Promise<boolean> {
    const job = await this.claim();
    if (job === null) return false;
    if (job === "exhausted") return true;

    const failure = await this.runErasers(job);
    if (failure) {
      await this.release(job, failure);
      return true;
    }

    try {
      await this.finalize(job);
    } catch {
      await this.release(job, { status: "retryable_failure", code: "finalization_failed" });
    }
    return true;
  }

  private leaseMs() {
    const seconds = Number(this.config.get<string>("DELETION_WORKER_LEASE_SECONDS"));
    return (seconds > 0 ? seconds : DEFAULT_LEASE_SECONDS) * 1000;
  }

  private claim(): Promise<ClaimedJob | "exhausted" | null> {
    return this.dataSource.transaction(async (manager) => {
      const job = await manager
        .createQueryBuilder(DeletionJob, "job")
        .where(
          `(job.status = 'queued' AND job.next_attempt_at <= now())
           OR (job.status = 'running' AND job.lease_until < now())`,
        )
        .orderBy("job.created_at")
        .limit(1)
        .setLock("pessimistic_write")
        .setOnLocked("skip_locked")
        .getOne();
      if (!job) return null;

      if (job.attempts >= DELETION_MAX_ATTEMPTS) {
        await manager.update(DeletionJob, job.id, {
          status: "failed",
          leaseUntil: null,
          nextAttemptAt: null,
          lastErrorCode: "lease_expired",
        });
        this.logger.warn("User deletion job failed code=lease_expired");
        return "exhausted";
      }

      const claimed = {
        id: job.id,
        userId: job.userId,
        attempts: job.attempts + 1,
        leaseUntil: new Date(Date.now() + this.leaseMs()),
      };
      await manager.update(DeletionJob, job.id, {
        status: "running",
        attempts: claimed.attempts,
        leaseUntil: claimed.leaseUntil,
        nextAttemptAt: null,
      });
      this.logger.log(`User deletion job claimed attempt=${claimed.attempts}`);
      return claimed;
    });
  }

  private async runErasers(job: ClaimedJob): Promise<Failure | null> {
    for (const eraser of this.registry.all()) {
      let result: EraseResult;
      try {
        result = await eraser.eraseUserData(job.userId, job.id);
      } catch {
        result = { status: "retryable_failure", code: `${eraser.name}_exception` };
      }
      if (result.status !== "succeeded") {
        this.logger.warn(
          `User deletion eraser failed eraser=${eraser.name} result=${result.status} code=${result.code}`,
        );
        return result;
      }
    }
    return null;
  }

  private async release(job: ClaimedJob, failure: Failure) {
    const failed =
      failure.status === "permanent_failure" || job.attempts >= DELETION_MAX_ATTEMPTS;
    const { affected } = await this.dataSource.manager.update(
      DeletionJob,
      { id: job.id, status: "running", leaseUntil: job.leaseUntil },
      failed
        ? { status: "failed", leaseUntil: null, nextAttemptAt: null, lastErrorCode: failure.code }
        : {
            status: "queued",
            leaseUntil: null,
            nextAttemptAt: new Date(Date.now() + DELETION_RETRY_DELAY_MS),
            lastErrorCode: failure.code,
          },
    );
    if (!affected) {
      this.logger.warn("User deletion job skipped reason=lease_lost");
      return;
    }
    if (failed) {
      this.logger.error(`User deletion job failed code=${failure.code} attempt=${job.attempts}`);
    } else {
      this.logger.warn(`User deletion retry scheduled code=${failure.code} attempt=${job.attempts}`);
    }
  }

  private async finalize(job: ClaimedJob) {
    const outcome = await this.dataSource.transaction(async (manager) => {
      await lockPolicy(manager);
      const user = await manager.findOne(User, {
        where: { id: job.userId },
        select: { id: true, status: true },
        lock: { mode: "pessimistic_write" },
      });
      const current = await manager.findOne(DeletionJob, {
        where: { id: job.id },
        lock: { mode: "pessimistic_write" },
      });

      if (current?.status === "succeeded" && user?.status === "deleted") {
        return "already_completed" as const;
      }
      if (
        !user ||
        !current ||
        user.status !== "deleting" ||
        current.status !== "running" ||
        current.leaseUntil?.getTime() !== job.leaseUntil.getTime()
      ) {
        return "lease_lost" as const;
      }

      for (const entity of [
        RegistrationConfirmation,
        LoginChallenge,
        EmailChangeChallenge,
        DeletionChallenge,
      ]) {
        await manager.delete(entity, { userId: job.userId });
      }
      if (await manager.exists(UserRole, { where: { userId: job.userId } })) {
        await manager.delete(UserRole, { userId: job.userId });
      }

      const now = new Date();
      await manager.update(
        User,
        { id: job.userId },
        {
          email: current.tombstoneEmail,
          displayName: null,
          photoKey: null,
          passwordHash: null,
          status: "deleted",
          updatedAt: now,
        },
      );
      await manager.update(DeletionJob, job.id, {
        status: "succeeded",
        finishedAt: now,
        leaseUntil: null,
        nextAttemptAt: null,
        lastErrorCode: null,
      });
      return "completed" as const;
    });

    if (outcome === "lease_lost") {
      this.logger.warn("User deletion job skipped reason=lease_lost");
      return;
    }
    this.logger.log(`User deletion anonymization ${outcome}`);
  }
}
