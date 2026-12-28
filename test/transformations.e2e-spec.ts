import { Controller, INestApplication, Logger, Post, Req, Res } from "@nestjs/common";
import { SchedulerRegistry } from "@nestjs/schedule";
import type { Request, Response } from "express";
import { mkdir, readdir, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { pipeline } from "stream/promises";
import request from "supertest";
import { DataSource } from "typeorm";

const TEMP_DIR = join(tmpdir(), "backend-app-e2e-transformations");
process.env.TRANSFORM_TMP_DIR = TEMP_DIR;

import { CurrentUserId } from "../src/access-control/authorization/decorators/current-user-id.decorator";
import { RequirePermission } from "../src/access-control/authorization/decorators/require-permission.decorator";
import { RbacBootstrapService } from "../src/access-control/rbac/services/rbac-bootstrap.service";
import { RbacPolicyService } from "../src/access-control/rbac/services/rbac-policy.service";
import { TokenService } from "../src/identity/authentication/services/token.service";
import type { Converter } from "../src/transformations/converters/converter";
import { ConverterRegistry } from "../src/transformations/converters/converter-registry.service";
import { transformationError } from "../src/transformations/helpers/transformation-errors";
import { TransformationIoService } from "../src/transformations/services/transformation-io.service";
import { TransformationService } from "../src/transformations/services/transformation.service";
import { TransformationsBootstrapService } from "../src/transformations/services/transformations-bootstrap.service";
import {
  TRANSFORMATIONS_ERASER,
  TransformationsEraser,
} from "../src/transformations/services/transformations-eraser.service";
import { TransformationsModule } from "../src/transformations/transformations.module";
import { DeletionEraserRegistry } from "../src/users/services/deletion-eraser-registry.service";
import { createTestApp } from "./helpers/create-test-app";
import { resetRbac } from "./helpers/rbac";

const MISSING_ID = "00000000-0000-4000-8000-000000000000";
const MAX_INPUT = 64;

@Controller("e2e-transformations")
class TestConvertController {
  constructor(
    private readonly io: TransformationIoService,
    private readonly transformations: TransformationService,
  ) {}

  @Post("convert")
  @RequirePermission("transformations", "convert")
  public async convert(
    @CurrentUserId() userId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const startedAt = new Date();
    const received = await this.io.receive(req, res, {
      maxInputBytes: MAX_INPUT,
      fields: ["targetFormat"],
    });
    if (received.status === "error") {
      const outcome = await this.transformations.reject({
        userId,
        type: "file",
        inputPath: received.inputPath,
        inputSize: received.inputSize,
        sourceFormat: null,
        targetFormat: received.fields.targetFormat ?? null,
        code: received.code,
        startedAt,
      });
      throw transformationError(outcome.status === "error" ? outcome.code : received.code);
    }

    const outcome = await this.transformations.run({
      userId,
      type: "file",
      inputPath: received.file.path,
      inputSize: received.file.size,
      sourceFormat: "txt",
      targetFormat: received.fields.targetFormat ?? "",
      params: {},
      limits: { timeoutMs: 200, maxOutputBytes: MAX_INPUT },
    });
    if (outcome.status === "error") {
      throw transformationError(outcome.code);
    }
    await this.io.send(res, outcome.transformationId, outcome.file);
  }
}

const converters: Converter[] = [
  {
    type: "file",
    source: "txt",
    target: "upper",
    async convert(input, output) {
      await pipeline(
        input,
        async function* (source) {
          for await (const chunk of source) yield Buffer.from(String(chunk).toUpperCase());
        },
        output,
      );
      return { status: "ok", contentType: "text/plain", extension: "txt", size: 0 };
    },
  },
  {
    type: "file",
    source: "txt",
    target: "slow",
    convert: (_input, _output, { signal }) =>
      new Promise((resolve) =>
        signal.addEventListener("abort", () => resolve({ status: "error", code: "invalid_input" })),
      ),
  },
  {
    type: "file",
    source: "txt",
    target: "broken",
    async convert() {
      throw new SyntaxError("Unexpected token in /secret/library/path.js");
    },
  },
];

describe("Transformations (e2e)", () => {
  const logged: jest.SpyInstance[] = [];
  let app: INestApplication;
  let db: DataSource;
  let adminId: string;
  let aliceId: string;
  let bobId: string;

  beforeAll(async () => {
    for (const level of ["log", "warn", "error"] as const) {
      logged.push(jest.spyOn(Logger.prototype, level).mockImplementation());
    }
    ({ app, db } = await createTestApp({
      imports: [TransformationsModule],
      controllers: [TestConvertController],
    }));
    app.get(SchedulerRegistry).deleteInterval("transform-temp-sweep");
    const registry = app.get(ConverterRegistry);
    converters.forEach((converter) => registry.register(converter));
  });

  afterAll(async () => {
    await app.close();
    await rm(TEMP_DIR, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  beforeEach(async () => {
    await db.query(`TRUNCATE users CASCADE`);
    await resetRbac(db);
    [{ id: adminId }, { id: aliceId }, { id: bobId }] = await db.query(
      `INSERT INTO users (email, status, password_hash) VALUES
         ('admin@gmail.com', 'active', 'hash'),
         ('alice@gmail.com', 'active', 'hash'),
         ('bob@gmail.com', 'active', 'hash')
       RETURNING id`,
    );
    process.env.RBAC_BOOTSTRAP_ADMIN_USER_ID = adminId;
    await app.get(RbacBootstrapService).bootstrap();
    process.env.RBAC_BOOTSTRAP_ADMIN_USER_ID = "";
    await rm(TEMP_DIR, { recursive: true, force: true });
    await mkdir(TEMP_DIR, { recursive: true, mode: 0o700 });
    logged.forEach((spy) => spy.mockClear());
  });

  const bootstrap = () => app.get(TransformationsBootstrapService);
  const http = () => request(app.getHttpServer());
  const cookie = (userId: string) =>
    `access_token=${app.get(TokenService).signPair(userId).accessToken}`;
  const convert = (userId: string, target: string, content: Buffer | string = "hello") =>
    http()
      .post("/e2e-transformations/convert")
      .set("Cookie", cookie(userId))
      .field("targetFormat", target)
      .attach("file", Buffer.from(content), { filename: "../../secret name.txt", contentType: "text/plain" });
  const history = (userId: string) =>
    db.query(
      `SELECT status, error_code, source_format, target_format, input_size::int, output_size::int, type
       FROM transformations WHERE user_id = $1 ORDER BY created_at, id`,
      [userId],
    );
  const tempFiles = () => readdir(TEMP_DIR);
  const logs = () => logged.flatMap((spy) => spy.mock.calls.map((call) => String(call[0])));
  const allowed = async (userId: string, action: string) =>
    (await app.get(RbacPolicyService).authorize(userId, "transformations", action)).allowed;

  describe("permissions bootstrap", () => {
    it("creates the permission and grants user and admin on first install", async () => {
      await expect(bootstrap().ensure()).resolves.toBe("installed");

      const actions = await db.query(
        `SELECT pa.name FROM permission_actions pa JOIN permissions p ON p.id = pa.permission_id
         WHERE p.name = 'transformations' ORDER BY pa.name`,
      );
      expect(actions.map((row: { name: string }) => row.name)).toEqual([
        "convert",
        "download",
        "download_any",
        "history",
        "history_any",
      ]);
      for (const action of ["convert", "history", "download"]) {
        expect(await allowed(aliceId, action)).toBe(true);
      }
      for (const action of ["history_any", "download_any"]) {
        expect(await allowed(aliceId, action)).toBe(false);
        expect(await allowed(adminId, action)).toBe(true);
      }
    });

    it("does not restore a revoked grant on a repeated run", async () => {
      await bootstrap().ensure();
      await db.query(
        `DELETE FROM grant_actions ga USING permission_actions pa, grants g, roles r
         WHERE ga.permission_action_id = pa.id AND pa.name = 'convert'
           AND ga.grant_id = g.id AND g.role_id = r.id AND r.name = 'user'`,
      );

      await expect(bootstrap().ensure()).resolves.toBe("already_installed");
      expect(await allowed(aliceId, "convert")).toBe(false);
      expect(await allowed(aliceId, "history")).toBe(true);
    });

    it("fails readiness without the user role and recovers once it exists", async () => {
      await db.query(`DELETE FROM user_roles`);
      await db.query(`DELETE FROM grant_actions`);
      await db.query(`DELETE FROM grants WHERE role_id IN (SELECT id FROM roles WHERE name = 'user')`);
      await db.query(`DELETE FROM roles WHERE name = 'user'`);

      await http().get("/health/ready").expect(503);
      expect(logs()).toContain("Transformations bootstrap blocked reason=missing_role role=user");
      expect(await db.query(`SELECT 1 FROM permissions WHERE name = 'transformations'`)).toEqual([]);

      await db.query(`INSERT INTO roles (name) VALUES ('user')`);
      await http().get("/health/ready").expect(200);
      expect(await db.query(`SELECT 1 FROM permissions WHERE name = 'transformations'`)).toHaveLength(1);
    });
  });

  describe("pipeline", () => {
    beforeEach(async () => {
      await bootstrap().ensure();
    });

    it("returns the whole result, records success and leaves no temporary files", async () => {
      const response = await convert(aliceId, "upper").expect(200);

      expect(response.text).toBe("HELLO");
      expect(response.headers["content-type"]).toBe("text/plain");
      const transformationId = response.headers["x-transformation-id"];
      expect(response.headers["content-disposition"]).toBe(
        `attachment; filename="${transformationId}.txt"`,
      );
      expect(await history(aliceId)).toEqual([
        {
          status: "success",
          error_code: null,
          source_format: "txt",
          target_format: "upper",
          input_size: 5,
          output_size: 5,
          type: "file",
        },
      ]);
      const [{ id }] = await db.query(`SELECT id FROM transformations`);
      expect(id).toBe(transformationId);
      expect(await tempFiles()).toEqual([]);
      expect(logs().join("\n")).not.toContain("secret name");
    });

    it("answers 401 without a session", async () => {
      await http()
        .post("/e2e-transformations/convert")
        .attach("file", Buffer.from("x"), "a.txt")
        .expect(401);
    });

    it("answers 403 before reading the file and records nothing", async () => {
      await db.query(`DELETE FROM user_roles WHERE user_id = $1`, [bobId]);

      const response = await convert(bobId, "upper").expect(403);

      expect(response.body.code).toBe("permission_denied");
      expect(await history(bobId)).toEqual([]);
      expect(await tempFiles()).toEqual([]);
    });

    it("answers 413 for a file over the limit and records the attempt", async () => {
      const response = await convert(aliceId, "upper", "x".repeat(MAX_INPUT + 1)).expect(413);

      expect(response.body.code).toBe("input_too_large");
      expect(await history(aliceId)).toMatchObject([
        { status: "error", error_code: "input_too_large", source_format: "unknown", target_format: "upper" },
      ]);
      expect(await tempFiles()).toEqual([]);
    });

    it("answers 400 when the file is missing", async () => {
      await http()
        .post("/e2e-transformations/convert")
        .set("Cookie", cookie(aliceId))
        .field("targetFormat", "upper")
        .expect(400);

      expect(await history(aliceId)).toMatchObject([{ status: "error", error_code: "missing_file" }]);
    });

    it("answers 415 for an unsupported direction", async () => {
      const response = await convert(aliceId, "pdf").expect(415);

      expect(response.body.code).toBe("unsupported_format");
      expect(await history(aliceId)).toMatchObject([
        { status: "error", error_code: "unsupported_format", target_format: "pdf" },
      ]);
      expect(await tempFiles()).toEqual([]);
    });

    it("stores an unsafe target format as unknown", async () => {
      await convert(aliceId, "../" + "x".repeat(40)).expect(415);

      expect(await history(aliceId)).toMatchObject([{ target_format: "unknown" }]);
    });

    it("answers 504 on timeout and cleans up", async () => {
      const response = await convert(aliceId, "slow").expect(504);

      expect(response.body.code).toBe("timeout");
      expect(await history(aliceId)).toMatchObject([{ status: "error", error_code: "timeout" }]);
      expect(await tempFiles()).toEqual([]);
    });

    it("answers 400 for a library failure without leaking its message", async () => {
      const response = await convert(aliceId, "broken").expect(400);

      expect(response.body).toEqual({
        statusCode: 400,
        code: "invalid_input",
        message: "File content could not be processed",
      });
      expect(JSON.stringify(response.body) + logs().join("\n")).not.toContain("/secret/library");
      expect(await tempFiles()).toEqual([]);
    });

    it("answers 503 without a result when history cannot be written", async () => {
      await db.query(
        `ALTER TABLE transformations ADD CONSTRAINT e2e_block_writes CHECK (false) NOT VALID`,
      );
      try {
        const response = await convert(aliceId, "upper").expect(503);

        expect(response.body.code).toBe("history_unavailable");
        expect(response.text).not.toContain("HELLO");
        expect(await tempFiles()).toEqual([]);
      } finally {
        await db.query(`ALTER TABLE transformations DROP CONSTRAINT e2e_block_writes`);
      }
    });

    it("writes an audit line with the request id", async () => {
      await convert(aliceId, "upper").set("X-Request-Id", "e2e-audit-1").expect(200);

      expect(logs()).toContainEqual(
        expect.stringMatching(
          new RegExp(`^Transformation completed transformationId=\\S+ userId=${aliceId} type=file source=txt target=upper inputSize=5 outputSize=5 durationMs=\\d+ result=success`),
        ),
      );
    });
  });

  describe("history", () => {
    const rows = async (userId: string, count: number, base = Date.UTC(2026, 11, 22, 10)) => {
      for (let i = 0; i < count; i++) {
        const createdAt = new Date(base + Math.floor(i / 2) * 1000).toISOString();
        await db.query(
          `INSERT INTO transformations
             (user_id, type, source_format, target_format, status, input_size, output_size,
              duration_ms, error_code, created_at, completed_at)
           VALUES ($1, $2, 'csv', 'json', 'success', 10, 20, 5, NULL, $3, $3)`,
          [userId, i % 2 ? "image" : "file", createdAt],
        );
      }
    };
    const page = (actor: string, path: string, query: Record<string, string> = {}) =>
      http().get(path).query(query).set("Cookie", cookie(actor));

    beforeEach(async () => {
      await bootstrap().ensure();
    });

    it("pages through the own history newest first, including equal timestamps", async () => {
      await rows(aliceId, 5);
      await rows(bobId, 2);
      const expected: { id: string }[] = await db.query(
        `SELECT id FROM transformations WHERE user_id = $1 ORDER BY created_at DESC, id DESC`,
        [aliceId],
      );

      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const response: request.Response = await page(
          aliceId,
          "/transformations/history",
          cursor ? { limit: "2", cursor } : { limit: "2" },
        ).expect(200);
        expect(response.body.items.length).toBeLessThanOrEqual(2);
        seen.push(...response.body.items.map((item: { id: string }) => item.id));
        cursor = response.body.nextCursor;
      } while (cursor);

      expect(seen).toEqual(expected.map((row) => row.id));
    });

    it("returns metadata only, with both file and image attempts", async () => {
      await rows(aliceId, 2);

      const response = await page(aliceId, "/transformations/history").expect(200);

      expect(response.body.items.map((item: { type: string }) => item.type).sort()).toEqual([
        "file",
        "image",
      ]);
      expect(Object.keys(response.body.items[0]).sort()).toEqual([
        "completedAt",
        "createdAt",
        "durationMs",
        "errorCode",
        "id",
        "inputSize",
        "outputSize",
        "sourceFormat",
        "status",
        "targetFormat",
        "type",
      ]);
      expect(response.body.items[0]).toMatchObject({ inputSize: 10, outputSize: 20 });
    });

    it("rejects an invalid cursor and invalid parameters", async () => {
      expect((await page(aliceId, "/transformations/history", { cursor: "bad!" }).expect(400)).body.code).toBe(
        "invalid_cursor",
      );
      expect((await page(aliceId, "/transformations/history", { limit: "101" }).expect(400)).body.code).toBe(
        "validation_failed",
      );
    });

    it("lets admin read another user's history", async () => {
      await rows(bobId, 3);

      const response = await page(adminId, `/users/${bobId}/transformations/history`).expect(200);

      expect(response.body.items).toHaveLength(3);
    });

    it("forbids another user's history without history_any, even for an unknown user", async () => {
      expect((await page(aliceId, `/users/${bobId}/transformations/history`).expect(403)).body.code).toBe(
        "permission_denied",
      );
      await page(aliceId, `/users/${MISSING_ID}/transformations/history`).expect(403);
    });

    it("answers 404 for an unknown user once the permission is granted", async () => {
      expect(
        (await page(adminId, `/users/${MISSING_ID}/transformations/history`).expect(404)).body.code,
      ).toBe("user_not_found");
      await page(adminId, `/users/not-a-uuid/transformations/history`).expect(400);
    });
  });

  describe("user deletion", () => {
    it("is registered as a required eraser", () => {
      expect(app.get(DeletionEraserRegistry).has(TRANSFORMATIONS_ERASER)).toBe(true);
    });

    it("erases only the user's history and is safe to repeat", async () => {
      await bootstrap().ensure();
      await convert(aliceId, "upper").expect(200);
      await convert(aliceId, "pdf").expect(415);
      await convert(bobId, "upper").expect(200);
      const eraser = app.get(TransformationsEraser);

      await expect(eraser.eraseUserData(aliceId, MISSING_ID)).resolves.toEqual({ status: "succeeded" });
      await expect(eraser.eraseUserData(aliceId, MISSING_ID)).resolves.toEqual({ status: "succeeded" });

      expect(await history(aliceId)).toEqual([]);
      expect(await history(bobId)).toHaveLength(1);
    });
  });
});
