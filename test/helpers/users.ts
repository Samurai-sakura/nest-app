import { DataSource } from "typeorm";

export const setUserStatus = (db: DataSource, userId: string, status: string) =>
  db.query(
    `UPDATE users SET
       status = $1::varchar,
       password_hash = CASE WHEN $1::varchar = 'deleted' THEN NULL ELSE password_hash END,
       display_name = CASE WHEN $1::varchar = 'deleted' THEN NULL ELSE display_name END,
       photo_key = CASE WHEN $1::varchar = 'deleted' THEN NULL ELSE photo_key END
     WHERE id = $2`,
    [status, userId],
  );
