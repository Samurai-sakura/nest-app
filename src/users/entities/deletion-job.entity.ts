import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
  Unique,
  UpdateDateColumn,
} from "typeorm";
import { User } from "./user.entity";

export type DeletionJobStatus = "queued" | "running" | "succeeded" | "failed";

@Entity("deletion_jobs")
@Unique("uq_deletion_jobs_user", ["userId"])
@Unique("uq_deletion_jobs_tombstone", ["tombstoneEmail"])
@Index("ix_deletion_jobs_claim", ["status", "nextAttemptAt", "leaseUntil"])
export class DeletionJob {
  @PrimaryColumn({ type: "char", length: 32 })
  id: string;

  @Column({ name: "user_id", type: "uuid" })
  userId: string;

  @ManyToOne(() => User, { onDelete: "RESTRICT" })
  @JoinColumn({ name: "user_id" })
  user: User;

  @Column({ type: "varchar", length: 10, default: "queued" })
  status: DeletionJobStatus;

  @Column({ type: "int", default: 0 })
  attempts: number;

  @Column({
    name: "next_attempt_at",
    type: "timestamptz",
    nullable: true,
    default: () => "now()",
  })
  nextAttemptAt: Date | null;

  @Column({ name: "lease_until", type: "timestamptz", nullable: true })
  leaseUntil: Date | null;

  @Column({ name: "last_error_code", type: "varchar", length: 50, nullable: true })
  lastErrorCode: string | null;

  @Column({ name: "tombstone_email", type: "varchar", length: 255 })
  tombstoneEmail: string;

  @CreateDateColumn({ name: "created_at", type: "timestamptz" })
  createdAt: Date;

  @UpdateDateColumn({ name: "updated_at", type: "timestamptz" })
  updatedAt: Date;

  @Column({ name: "finished_at", type: "timestamptz", nullable: true })
  finishedAt: Date | null;
}
