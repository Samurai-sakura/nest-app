import { MigrationInterface, QueryRunner } from "typeorm";

export class CreateTransformationsMigration implements MigrationInterface {
  name = "CreateTransformationsMigration1795737600000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "transformations" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "user_id" uuid NOT NULL,
        "type" character varying(10) NOT NULL,
        "source_format" character varying(20) NOT NULL,
        "target_format" character varying(20) NOT NULL,
        "status" character varying(10) NOT NULL,
        "input_size" bigint NOT NULL,
        "output_size" bigint,
        "duration_ms" integer NOT NULL,
        "error_code" character varying(40),
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL,
        "completed_at" TIMESTAMP WITH TIME ZONE NOT NULL,
        CONSTRAINT "pk_transformations" PRIMARY KEY ("id"),
        CONSTRAINT "fk_transformations_user" FOREIGN KEY ("user_id")
          REFERENCES "users" ("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
        CONSTRAINT "chk_transformations_type" CHECK ("type" IN ('file', 'image')),
        CONSTRAINT "chk_transformations_status" CHECK ("status" IN ('success', 'error')),
        CONSTRAINT "chk_transformations_outcome" CHECK (
          ("status" = 'success' AND "output_size" IS NOT NULL AND "error_code" IS NULL)
          OR ("status" = 'error' AND "output_size" IS NULL AND "error_code" IS NOT NULL)
        ),
        CONSTRAINT "chk_transformations_sizes" CHECK (
          "input_size" >= 0 AND ("output_size" IS NULL OR "output_size" >= 0)
        ),
        CONSTRAINT "chk_transformations_duration" CHECK ("duration_ms" >= 0),
        CONSTRAINT "chk_transformations_completed" CHECK ("completed_at" >= "created_at")
      )
    `);

    await queryRunner.query(
      `CREATE INDEX "ix_transformations_user_created_id" ON "transformations" ("user_id", "created_at", "id")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "transformations"`);
  }
}
