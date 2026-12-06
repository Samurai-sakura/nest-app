import { MigrationInterface, QueryRunner } from "typeorm";

export class AddUserDeletionConstraintsMigration implements MigrationInterface {
  name = "AddUserDeletionConstraintsMigration1795564800000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "users" ALTER COLUMN "password_hash" DROP NOT NULL`);

    await queryRunner.query(`
      ALTER TABLE "users"
      ADD CONSTRAINT "chk_users_deleted_anonymized" CHECK (
        ("status" = 'deleted'
          AND "password_hash" IS NULL
          AND "display_name" IS NULL
          AND "photo_key" IS NULL)
        OR ("status" <> 'deleted' AND "password_hash" IS NOT NULL)
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "users" DROP CONSTRAINT "chk_users_deleted_anonymized"`);
    await queryRunner.query(`ALTER TABLE "users" ALTER COLUMN "password_hash" SET NOT NULL`);
  }
}
