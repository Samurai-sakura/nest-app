import { MigrationInterface, QueryRunner } from "typeorm";

export class AddUserListIndexesMigration implements MigrationInterface {
  name = "AddUserListIndexesMigration1795651200000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE INDEX "users_list_created_id_idx" ON "users" ("created_at", "id")`,
    );
    await queryRunner.query(
      `CREATE INDEX "users_list_status_created_id_idx" ON "users" ("status", "created_at", "id")`,
    );
    await queryRunner.query(
      `CREATE INDEX "users_list_status_id_created_idx" ON "users" ("status", "id", "created_at")`,
    );
    await queryRunner.query(
      `CREATE INDEX "users_list_email_prefix_idx" ON "users" ("email" text_pattern_ops)`,
    );
    await queryRunner.query(`
      CREATE INDEX "users_list_name_prefix_idx" ON "users"
        (lower(normalize("display_name", NFC)) text_pattern_ops)
        WHERE "display_name" IS NOT NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "users_list_name_prefix_idx"`);
    await queryRunner.query(`DROP INDEX "users_list_email_prefix_idx"`);
    await queryRunner.query(`DROP INDEX "users_list_status_id_created_idx"`);
    await queryRunner.query(`DROP INDEX "users_list_status_created_id_idx"`);
    await queryRunner.query(`DROP INDEX "users_list_created_id_idx"`);
  }
}
