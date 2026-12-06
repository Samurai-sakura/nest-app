import { MigrationInterface, QueryRunner } from "typeorm";

export class CreateDeletionTablesMigration implements MigrationInterface {
  name = "CreateDeletionTablesMigration1795478400000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "deletion_challenges" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "user_id" uuid NOT NULL,
        "method" character varying(20) NOT NULL,
        "secret_hash" character varying(64) NOT NULL,
        "last_sent_at" TIMESTAMP WITH TIME ZONE NOT NULL,
        "attempts" integer NOT NULL DEFAULT 0,
        "consumed_at" TIMESTAMP WITH TIME ZONE,
        "consumed_reason" character varying(20),
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "pk_deletion_challenges" PRIMARY KEY ("id"),
        CONSTRAINT "fk_deletion_challenges_user" FOREIGN KEY ("user_id")
          REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE NO ACTION,
        CONSTRAINT "chk_deletion_challenges_method"
          CHECK ("method" IN ('otp', 'magic_link')),
        CONSTRAINT "chk_deletion_challenges_attempts"
          CHECK ("attempts" BETWEEN 0 AND 5),
        CONSTRAINT "chk_deletion_challenges_reason" CHECK (
          "consumed_reason" IN (
            'confirmed', 'replaced', 'attempts_exhausted', 'user_inactive', 'job_exists'
          )
        ),
        CONSTRAINT "chk_deletion_challenges_consumed"
          CHECK (("consumed_at" IS NULL) = ("consumed_reason" IS NULL))
      )
    `);

    await queryRunner.query(
      `CREATE UNIQUE INDEX "uq_deletion_challenge_active_user" ON "deletion_challenges" ("user_id") WHERE "consumed_at" IS NULL`,
    );

    await queryRunner.query(`
      CREATE TABLE "deletion_jobs" (
        "id" character(32) NOT NULL,
        "user_id" uuid NOT NULL,
        "status" character varying(10) NOT NULL DEFAULT 'queued',
        "attempts" integer NOT NULL DEFAULT 0,
        "next_attempt_at" TIMESTAMP WITH TIME ZONE DEFAULT now(),
        "lease_until" TIMESTAMP WITH TIME ZONE,
        "last_error_code" character varying(50),
        "tombstone_email" character varying(255) NOT NULL,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "finished_at" TIMESTAMP WITH TIME ZONE,
        CONSTRAINT "pk_deletion_jobs" PRIMARY KEY ("id"),
        CONSTRAINT "uq_deletion_jobs_user" UNIQUE ("user_id"),
        CONSTRAINT "uq_deletion_jobs_tombstone" UNIQUE ("tombstone_email"),
        CONSTRAINT "fk_deletion_jobs_user" FOREIGN KEY ("user_id")
          REFERENCES "users" ("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
        CONSTRAINT "chk_deletion_jobs_id" CHECK ("id" ~ '^[0-9a-f]{32}$'),
        CONSTRAINT "chk_deletion_jobs_status"
          CHECK ("status" IN ('queued', 'running', 'succeeded', 'failed')),
        CONSTRAINT "chk_deletion_jobs_attempts" CHECK ("attempts" BETWEEN 0 AND 5),
        CONSTRAINT "chk_deletion_jobs_tombstone"
          CHECK ("tombstone_email" ~ '^deleted\\.[0-9a-f]{32}@example\\.invalid$'),
        CONSTRAINT "chk_deletion_jobs_queued"
          CHECK ("status" <> 'queued' OR "next_attempt_at" IS NOT NULL),
        CONSTRAINT "chk_deletion_jobs_lease"
          CHECK (("status" = 'running') = ("lease_until" IS NOT NULL)),
        CONSTRAINT "chk_deletion_jobs_finished"
          CHECK (("status" = 'succeeded') = ("finished_at" IS NOT NULL))
      )
    `);

    await queryRunner.query(
      `CREATE INDEX "ix_deletion_jobs_claim" ON "deletion_jobs" ("status", "next_attempt_at", "lease_until")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "deletion_jobs"`);
    await queryRunner.query(`DROP TABLE "deletion_challenges"`);
  }
}
