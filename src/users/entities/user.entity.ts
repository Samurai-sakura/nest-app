import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from "typeorm";

export type UserStatus =
  | "pending"
  | "active"
  | "blocked"
  | "deleting"
  | "deleted";

@Entity("users")
@Unique("uq_users_photo_key", ["photoKey"])
@Index("users_list_created_id_idx", ["createdAt", "id"])
@Index("users_list_status_created_id_idx", ["status", "createdAt", "id"])
@Index("users_list_status_id_created_idx", ["status", "id", "createdAt"])
@Index("users_list_email_prefix_idx", { synchronize: false })
@Index("users_list_name_prefix_idx", { synchronize: false })
export class User {
  @PrimaryGeneratedColumn("uuid")
  id: string;

  @Column({ type: "varchar", length: 255, unique: true })
  email: string;

  @Column({ name: "display_name", type: "varchar", length: 80, nullable: true })
  displayName: string | null;

  @Column({ name: "photo_key", type: "varchar", length: 255, nullable: true })
  photoKey: string | null;

  @Column({ type: "varchar", length: 20 })
  status: UserStatus;

  // null только у анонимизированного пользователя в статусе deleted
  @Column({ name: "password_hash", type: "varchar", length: 250, nullable: true })
  passwordHash: string | null;

  @CreateDateColumn({ name: "created_at", type: "timestamptz" })
  createdAt: Date;

  @UpdateDateColumn({ name: "updated_at", type: "timestamptz" })
  updatedAt: Date;
}
