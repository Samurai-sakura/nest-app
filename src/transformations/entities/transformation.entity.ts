import { Column, Entity, Index, PrimaryColumn, ValueTransformer } from "typeorm";

export type TransformationType = "file" | "image";
export type TransformationStatus = "success" | "error";

export const bigintToNumber: ValueTransformer = {
  to: (value: number | null | undefined) => value,
  from: (value: string | null) => (value === null ? null : Number(value)),
};

@Entity("transformations")
@Index("ix_transformations_user_created_id", ["userId", "createdAt", "id"])
export class Transformation {
  @PrimaryColumn("uuid")
  id: string;

  @Column({ name: "user_id", type: "uuid" })
  userId: string;

  @Column({ type: "varchar", length: 10 })
  type: TransformationType;

  @Column({ name: "source_format", type: "varchar", length: 20 })
  sourceFormat: string;

  @Column({ name: "target_format", type: "varchar", length: 20 })
  targetFormat: string;

  @Column({ type: "varchar", length: 10 })
  status: TransformationStatus;

  @Column({ name: "input_size", type: "bigint", transformer: bigintToNumber })
  inputSize: number;

  @Column({
    name: "output_size",
    type: "bigint",
    nullable: true,
    transformer: bigintToNumber,
  })
  outputSize: number | null;

  @Column({ name: "duration_ms", type: "int" })
  durationMs: number;

  @Column({ name: "error_code", type: "varchar", length: 40, nullable: true })
  errorCode: string | null;

  @Column({ name: "created_at", type: "timestamptz" })
  createdAt: Date;

  @Column({ name: "completed_at", type: "timestamptz" })
  completedAt: Date;
}
