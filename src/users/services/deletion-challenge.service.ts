import { HttpException, Injectable, Logger } from "@nestjs/common";
import { DeletionChallengeResponse } from "../dto/deletion-challenge-responses.dto";
import { ConfigService } from "@nestjs/config";
import { DataSource, EntityManager, IsNull } from "typeorm";
import {
  idempotencyKeyConflict,
  isJobKeyConflict,
  usersUnavailable,
} from "../helpers/users-errors";
import { User } from "../entities/user.entity";
import { ConfirmationMethod } from "../../identity/confirmation-method";
import { InjectDataSource } from "@nestjs/typeorm";
import {
  CONFIRMATION_LINK_TOKEN_PATTERN,
  CONFIRMATION_MAX_ATTEMPTS,
  CONFIRMATION_RESEND_AFTER_SECONDS,
  CONFIRMATION_TTL_SECONDS,
  generateSecret,
  hashSecret,
  isExpired,
  secondsUntilResend,
  secretMatches,
} from "../../identity/confirmation/confirmation-secret";
import { DeletionChallenge } from "../entities/deletion-challenge.entity";
import { DeletionJob } from "../entities/deletion-job.entity";
import { DeletionSendLimiter } from "./deletion-send-limiter.service";
import { invalidSession } from "../../identity/authentication/helpers/auth-errors";
import {
  consumedDeletionChallenge,
  deletionChallengeExpired,
  deletionJobExists,
  invalidDeletionChallenge,
  invalidDeletionCode,
  lastDeletionAttemptFailed,
} from "../helpers/deletion-errors";
import {
  emailDeliveryFailed,
  resendTooEarly,
} from "../../identity/confirmation/confirmation-errors";
import { MailService } from "../../mail/mail.service";
import { DeletionConfirmDto } from "../dto/deletion-confirm.dto";
import { DeleteUserDTO } from "../dto/delete-user.dto";
import { lockPolicy } from "../../access-control/rbac/helpers/policy-lock";
import { acceptDeletion } from "../helpers/deletion-acceptance";

type ConfirmationInput = {
  challengeId: string;
  secret: string;
  method: ConfirmationMethod;
};

@Injectable()
export class DeletionChallengeService {
  private readonly logger = new Logger(DeletionChallengeService.name);

  constructor(
    private readonly config: ConfigService,
    @InjectDataSource()
    private readonly dataSource: DataSource,
    private readonly sendLimiter: DeletionSendLimiter,
    private readonly mailService: MailService,
  ) {}

  public async start(userId: string): Promise<DeletionChallengeResponse> {
    const method = this.config.getOrThrow<ConfirmationMethod>(
      "DELETION_CONFIRMATION_METHOD",
    );

    const secret = generateSecret(method);

    const result = await this.runTransaction(async (manager) => {
      const user = await this.lockUser(manager, userId);

      if (!user || user.status !== "active") {
        return { status: "inactive" as const };
      }

      const challenge = await this.lockActiveChallenge(manager, userId);
      const job = await this.lockJob(manager, userId);

      if (job) {
        return { status: "job_exists" as const };
      }
      const wait = challenge ? secondsUntilResend(challenge.lastSentAt) : 0;
      if (challenge && wait > 0) {
        return { status: "too_early" as const, wait };
      }

      this.sendLimiter.check(userId);

      const now = new Date();
      if (challenge) {
        await manager.update(DeletionChallenge, challenge.id, {
          consumedAt: now,
          consumedReason: "replaced",
        });
      }

      const created = await manager.save(
        manager.create(DeletionChallenge, {
          userId: userId,
          method,
          secretHash: hashSecret(this.hmacKey(), secret),
          lastSentAt: now,
        }),
      );
      return {
        status: "created" as const,
        challenge: created,
        email: user.email,
      };
    });

    if (result.status === "inactive") {
      this.logger.warn("Deletion challenge rejected reason=user_inactive");
      throw invalidSession();
    }
    if (result.status === "job_exists") {
      this.logger.warn("Deletion challenge rejected reason=job_exists");
      throw deletionJobExists();
    }
    if (result.status === "too_early") {
      this.logger.warn("Deletion challenge rejected reason=too_early");
      throw resendTooEarly(result.wait);
    }

    const { challenge, email } = result;
    this.logger.log(`Deletion challenge created method=${method}`);
    this.sendLimiter.record(userId);

    try {
      await this.send(email, challenge, secret);
    } catch (error) {
      this.logger.error(
        `Deletion challenge send failed method=${method} errorCode=${this.errorCode(error)}`,
      );
      throw emailDeliveryFailed({
        confirmationRequired: true,
        method,
        challengeId: challenge.id,
        retryAfterSeconds: CONFIRMATION_RESEND_AFTER_SECONDS,
      });
    }

    this.logger.log(`Deletion challenge sent method=${method}`);
    return {
      confirmationRequired: true,
      method,
      challengeId: challenge.id,
      expiresInSeconds: CONFIRMATION_TTL_SECONDS,
      resendAfterSeconds: CONFIRMATION_RESEND_AFTER_SECONDS,
    };
  }

  private async send(
    email: string,
    challenge: DeletionChallenge,
    secret: string,
  ) {
    if (challenge.method === "otp") {
      await this.mailService.sendDeletionOtp(email, secret);
      return;
    }
    const origin = this.config.getOrThrow<string>("FRONTEND_ORIGIN");
    const link = `${origin}/users/${challenge.userId}/deletion-confirm#token=${challenge.id}.${secret}`;
    await this.mailService.sendDeletionMagicLink(email, link);
  }

  public async resend(
    userId: string,
    challengeId: string,
  ): Promise<DeletionChallengeResponse> {
    const result = await this.runTransaction(async (manager) => {
      const user = await this.lockUser(manager, userId);
      if (!user || user.status !== "active") {
        return { status: "inactive" as const };
      }

      const challenge = await manager.findOne(DeletionChallenge, {
        where: { id: challengeId, userId },
        lock: { mode: "pessimistic_write" },
      });
      if (!challenge) {
        return { status: "invalid" as const };
      }
      if (challenge.consumedAt) {
        return {
          status: "consumed" as const,
          reason: challenge.consumedReason,
        };
      }

      const wait = secondsUntilResend(challenge.lastSentAt);
      if (wait > 0) {
        return { status: "too_early" as const, wait };
      }

      this.sendLimiter.check(userId);

      const secret = generateSecret(challenge.method);
      await manager.update(DeletionChallenge, challenge.id, {
        secretHash: hashSecret(this.hmacKey(), secret),
        attempts: 0,
        lastSentAt: new Date(),
      });

      return {
        status: "ok" as const,
        email: user.email,
        challenge,
        secret,
      };
    });

    if (result.status === "inactive") {
      this.logger.warn(
        "Deletion challenge resend rejected reason=user_inactive",
      );
      throw invalidSession();
    }
    if (result.status === "invalid") {
      this.logger.warn("Deletion challenge resend rejected reason=not_found");
      throw invalidDeletionChallenge();
    }
    if (result.status === "consumed") {
      this.logger.warn(
        `Deletion challenge resend rejected reason=${result.reason ?? "consumed"}`,
      );
      throw consumedDeletionChallenge(result.reason);
    }
    if (result.status === "too_early") {
      this.logger.warn("Deletion challenge resend rejected reason=too_early");
      throw resendTooEarly(result.wait);
    }

    const { challenge, secret, email } = result;
    this.sendLimiter.record(userId);
    try {
      await this.send(email, challenge, secret);
    } catch (error) {
      this.logger.error(
        `Deletion challenge resend failed method=${challenge.method} errorCode=${this.errorCode(error)}`,
      );
      throw emailDeliveryFailed({
        confirmationRequired: true,
        method: challenge.method,
        challengeId: challenge.id,
        retryAfterSeconds: CONFIRMATION_RESEND_AFTER_SECONDS,
      });
    }

    this.logger.log(`Deletion challenge resent method=${challenge.method}`);
    return this.confirmationResponse(challenge.id, challenge.method);
  }

  public async confirm(
    userId: string,
    jobId: string,
    dto: DeletionConfirmDto,
  ): Promise<DeleteUserDTO> {
    const input = this.parseConfirmation(dto);
    if (!input) {
      this.logger.warn("Deletion confirm rejected reason=invalid_input");
      throw invalidDeletionChallenge();
    }

    let result: Awaited<ReturnType<DeletionChallengeService["confirmTransaction"]>>;
    try {
      result = await this.confirmTransaction(userId, jobId, input);
    } catch (error) {
      if (!isJobKeyConflict(error)) throw error;
      result = await this.confirmTransaction(userId, jobId, input);
    }

    switch (result.status) {
      case "accepted":
      case "repeated":
      case "job_exists":
        this.logger.log(`User deletion ${result.status} scope=self`);
        return {
          jobId: result.job.id,
          status: result.job.status,
          statusUrl: `/users/${userId}/deletion-status`,
        };
      case "key_conflict":
        this.logger.warn(
          "User deletion rejected reason=idempotency_key_conflict scope=self",
        );
        throw idempotencyKeyConflict();
      case "inactive":
        this.logger.warn("Deletion confirm rejected reason=user_inactive");
        throw invalidSession();
      case "invalid":
        this.logger.warn("Deletion confirm rejected reason=not_found");
        throw invalidDeletionChallenge();
      case "consumed":
        this.logger.warn(
          `Deletion confirm rejected reason=${result.reason ?? "consumed"}`,
        );
        throw consumedDeletionChallenge(result.reason);
      case "expired":
        this.logger.warn("Deletion confirm rejected reason=expired");
        throw deletionChallengeExpired();
      case "wrong":
        this.logger.warn(
          `Deletion confirm rejected reason=invalid_secret method=${input.method}`,
        );
        throw invalidDeletionCode();
      case "exhausted_now":
        this.logger.warn("Deletion confirm rejected reason=attempts_exhausted");
        throw lastDeletionAttemptFailed();
    }
  }

  private confirmTransaction(
    userId: string,
    jobId: string,
    input: ConfirmationInput,
  ) {
    return this.runTransaction(async (manager) => {
      const keyOwner = await manager.findOne(DeletionJob, {
        where: { id: jobId },
        select: { id: true, userId: true, status: true },
      });
      if (keyOwner) {
        return keyOwner.userId === userId
          ? { status: "repeated" as const, job: keyOwner }
          : { status: "key_conflict" as const };
      }

      await lockPolicy(manager);
      const user = await this.lockUser(manager, userId);
      if (!user) {
        return { status: "inactive" as const };
      }

      const challenge = await manager.findOne(DeletionChallenge, {
        where: { id: input.challengeId, userId },
        lock: { mode: "pessimistic_write" },
      });

      if (!challenge || challenge.method !== input.method) {
        return { status: "invalid" as const };
      }
      if (challenge.consumedAt) {
        if (challenge.consumedReason === "job_exists") {
          const job = await this.lockJob(manager, userId);
          if (job) {
            return { status: "job_exists" as const, job };
          }
        }
        return { status: "consumed" as const, reason: challenge.consumedReason };
      }
      if (isExpired(challenge.lastSentAt)) {
        return { status: "expired" as const };
      }

      const now = new Date();

      if (user.status !== "active") {
        await manager.update(DeletionChallenge, challenge.id, {
          consumedAt: now,
          consumedReason: "user_inactive",
        });
        return { status: "inactive" as const };
      }

      if (!secretMatches(this.hmacKey(), input.secret, challenge.secretHash)) {
        if (challenge.method === "magic_link") {
          return { status: "wrong" as const };
        }
        const attempts = challenge.attempts + 1;
        const exhausted = attempts >= CONFIRMATION_MAX_ATTEMPTS;
        await manager.update(DeletionChallenge, challenge.id, {
          attempts,
          ...(exhausted && {
            consumedAt: now,
            consumedReason: "attempts_exhausted" as const,
          }),
        });
        return { status: exhausted ? ("exhausted_now" as const) : ("wrong" as const) };
      }

      const existing = await this.lockJob(manager, userId);
      if (existing) {
        await manager.update(DeletionChallenge, challenge.id, {
          consumedAt: now,
          consumedReason: "job_exists",
        });
        return { status: "job_exists" as const, job: existing };
      }

      await manager.update(DeletionChallenge, challenge.id, {
        consumedAt: now,
        consumedReason: "confirmed",
      });
      await acceptDeletion(manager, userId, jobId);

      return {
        status: "accepted" as const,
        job: { id: jobId, status: "queued" as const },
      };
    });
  }

  private parseConfirmation(dto: DeletionConfirmDto): ConfirmationInput | null {
    if (dto.token !== undefined) {
      const match = CONFIRMATION_LINK_TOKEN_PATTERN.exec(dto.token);
      return match
        ? { challengeId: match[1], secret: match[2], method: "magic_link" }
        : null;
    }
    if (dto.challengeId === undefined || dto.code === undefined) {
      return null;
    }
    return { challengeId: dto.challengeId, secret: dto.code, method: "otp" };
  }

  private async runTransaction<T>(
    work: (manager: EntityManager) => Promise<T>,
  ) {
    try {
      return await this.dataSource.transaction(work);
    } catch (error) {
      if (error instanceof HttpException || isJobKeyConflict(error)) {
        throw error;
      }
      this.logger.error(
        `Deletion challenge transaction failed errorCode=${this.errorCode(error)}`,
      );
      throw usersUnavailable();
    }
  }

  private lockUser(manager: EntityManager, userId: string) {
    return manager.findOne(User, {
      where: { id: userId },
      select: { id: true, email: true, status: true },
      lock: { mode: "pessimistic_write" },
    });
  }

  private lockJob(manager: EntityManager, userId: string) {
    return manager.findOne(DeletionJob, {
      where: { userId },
      lock: { mode: "pessimistic_write" },
    });
  }

  private lockActiveChallenge(manager: EntityManager, userId: string) {
    return manager.findOne(DeletionChallenge, {
      where: { userId, consumedAt: IsNull() },
      lock: { mode: "pessimistic_write" },
    });
  }

  private hmacKey() {
    return this.config.getOrThrow<string>("DELETION_CHALLENGE_HMAC_KEY");
  }

  private errorCode(error: unknown) {
    const code = (error as { code?: unknown } | null)?.code;
    return typeof code === "string" ? code : "unknown";
  }

  private confirmationResponse(
    challengeId: string,
    method: ConfirmationMethod,
  ): DeletionChallengeResponse {
    return {
      confirmationRequired: true,
      method,
      challengeId,
      expiresInSeconds: CONFIRMATION_TTL_SECONDS,
      resendAfterSeconds: CONFIRMATION_RESEND_AFTER_SECONDS,
    };
  }
}