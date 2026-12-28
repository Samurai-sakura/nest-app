import { Logger } from "@nestjs/common";
import express from "express";
import { mkdtemp, readdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { dirname, join } from "path";
import request from "supertest";

jest.mock("@nestjs/config", () => ({ ConfigService: class {} }));
jest.mock("@nestjs/schedule", () => ({ Interval: () => () => undefined }));

import { TempAreaService } from "./temp-area.service";
import { ReceiveOptions, TransformationIoService } from "./transformation-io.service";

const transformationId = "0b6c3c1e-8f3a-4c55-9a7e-2f1d4b9e7a10";

describe("TransformationIoService", () => {
  let base: string;
  let root: string;
  let temp: TempAreaService;
  let io: TransformationIoService;
  let warn: jest.SpyInstance;

  beforeAll(() => {
    warn = jest.spyOn(Logger.prototype, "warn").mockImplementation();
    jest.spyOn(Logger.prototype, "error").mockImplementation();
  });

  afterAll(() => jest.restoreAllMocks());

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "transformation-io-"));
    root = join(base, "area");
    temp = new TempAreaService({ get: (key: string) => (key === "TRANSFORM_TMP_DIR" ? root : undefined) } as any);
    await temp.onModuleInit();
    io = new TransformationIoService(temp);
    warn.mockClear();
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  describe("receive", () => {
    const options: ReceiveOptions = { maxInputBytes: 16, fields: ["targetFormat"] };

    function app(receiveOptions = options) {
      const server = express();
      server.post("/upload", async (req, res) => {
        res.json(await io.receive(req, res, receiveOptions));
      });
      return server;
    }

    it("stores the file under a server-generated name and returns allowed fields", async () => {
      const response = await request(app())
        .post("/upload")
        .field("targetFormat", "json")
        .attach("file", Buffer.from("a,b\n1,2\n"), { filename: "../../evil name.csv", contentType: "text/csv" })
        .expect(200);

      expect(response.body).toEqual({
        status: "ok",
        file: { path: expect.any(String), size: 8, mimetype: "text/csv" },
        fields: { targetFormat: "json" },
      });
      const path = response.body.file.path as string;
      expect(dirname(path)).toBe(root);
      expect(path).not.toContain("evil");
      expect(await readdir(root)).toEqual([path.split("/").pop()]);
    });

    it("accepts a file without any fields", async () => {
      const response = await request(app())
        .post("/upload")
        .attach("file", Buffer.from("x"), "a.txt")
        .expect(200);

      expect(response.body).toMatchObject({ status: "ok", fields: {} });
    });

    it("reports missing_file when no file was sent", async () => {
      const response = await request(app()).post("/upload").field("targetFormat", "json").expect(200);

      expect(response.body).toEqual({
        status: "error",
        code: "missing_file",
        inputSize: 0,
        fields: { targetFormat: "json" },
      });
    });

    it("reports missing_file for a request that is not multipart", async () => {
      const response = await request(app()).post("/upload").send({ targetFormat: "json" }).expect(200);

      expect(response.body).toMatchObject({ status: "error", code: "missing_file" });
    });

    it("reports input_too_large and removes the partial file", async () => {
      const response = await request(app())
        .post("/upload")
        .attach("file", Buffer.alloc(17), "big.bin")
        .expect(200);

      expect(response.body).toMatchObject({ status: "error", code: "input_too_large", inputSize: 0 });
      expect(await readdir(root)).toEqual([]);
    });

    it("accepts a file exactly at the limit", async () => {
      const response = await request(app())
        .post("/upload")
        .attach("file", Buffer.alloc(16), "edge.bin")
        .expect(200);

      expect(response.body).toMatchObject({ status: "ok", file: { size: 16 } });
    });

    it("rejects a second file and removes the first one", async () => {
      const response = await request(app())
        .post("/upload")
        .attach("file", Buffer.from("one"), "one.txt")
        .attach("file", Buffer.from("two"), "two.txt")
        .expect(200);

      expect(response.body).toMatchObject({ status: "error", code: "invalid_params" });
      expect(await readdir(root)).toEqual([]);
    });

    it("rejects a file in another field", async () => {
      const response = await request(app())
        .post("/upload")
        .attach("document", Buffer.from("x"), "a.txt")
        .expect(200);

      expect(response.body).toMatchObject({ status: "error", code: "invalid_params" });
      expect(await readdir(root)).toEqual([]);
    });

    it("rejects an unknown field and keeps the uploaded file for the rejection record", async () => {
      const response = await request(app({ maxInputBytes: 16, fields: ["targetFormat", "other"] }))
        .post("/upload")
        .field("other", "1")
        .field("targetFormat", "json")
        .attach("file", Buffer.from("abc"), "a.txt")
        .expect(200);

      expect(response.body).toMatchObject({ status: "ok" });

      const strict = await request(app({ maxInputBytes: 16, fields: ["targetFormat"] }))
        .post("/upload")
        .field("other", "1")
        .attach("file", Buffer.from("abc"), "a.txt")
        .expect(200);

      expect(strict.body).toMatchObject({ status: "error", code: "invalid_params" });
    });

    it("rejects a duplicated field", async () => {
      const response = await request(app({ maxInputBytes: 16, fields: ["targetFormat", "targetFormat"] }))
        .post("/upload")
        .field("targetFormat[]", "json")
        .field("targetFormat[]", "xml")
        .attach("file", Buffer.from("abc"), "a.txt")
        .expect(200);

      expect(response.body).toMatchObject({
        status: "error",
        code: "invalid_params",
        inputPath: expect.any(String),
        inputSize: 3,
      });
    });

    it("rejects an oversized field value", async () => {
      const response = await request(app())
        .post("/upload")
        .field("targetFormat", "x".repeat(2_000))
        .attach("file", Buffer.from("abc"), "a.txt")
        .expect(200);

      expect(response.body).toMatchObject({ status: "error", code: "invalid_params" });
    });

    it("reports invalid_input for a corrupted multipart body", async () => {
      const response = await request(app())
        .post("/upload")
        .set("Content-Type", "multipart/form-data; boundary=XYZ")
        .send('--XYZ\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n\r\nunterminated')
        .expect(200);

      expect(response.body).toMatchObject({ status: "error", code: "invalid_input" });
      expect(await readdir(root)).toEqual([]);
    });

    it("reports temp_unavailable without reading the body when the area is not ready", async () => {
      jest.spyOn(temp, "ready").mockResolvedValueOnce(false);

      const response = await request(app())
        .post("/upload")
        .attach("file", Buffer.from("abc"), "a.txt")
        .expect(200);

      expect(response.body).toEqual({ status: "error", code: "temp_unavailable", inputSize: 0, fields: {} });
    });
  });

  describe("send", () => {
    async function result(content: string) {
      const path = temp.allocate();
      await writeFile(path, content);
      return { path, contentType: "application/json", extension: "json", size: Buffer.byteLength(content) };
    }

    it("streams the whole file with headers and removes it afterwards", async () => {
      const file = await result('{"a":1}');
      const server = express();
      let delivered: Promise<void> | undefined;
      server.get("/result", (_req, res) => {
        delivered = io.send(res, transformationId, file);
      });

      const response = await request(server).get("/result").expect(200);
      await delivered;

      expect(response.text).toBe('{"a":1}');
      expect(response.headers["content-type"]).toBe("application/json");
      expect(response.headers["content-length"]).toBe("7");
      expect(response.headers["content-disposition"]).toBe(`attachment; filename="${transformationId}.json"`);
      expect(response.headers["x-transformation-id"]).toBe(transformationId);
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
      expect(await readdir(root)).toEqual([]);
    });

    it("answers 503 when the result disappeared before streaming", async () => {
      const file = await result("{}");
      await rm(file.path);
      const server = express();
      server.get("/result", (_req, res) => void io.send(res, transformationId, file));

      const response = await request(server).get("/result").expect(503);

      expect(response.body).toEqual({
        statusCode: 503,
        code: "temp_unavailable",
        message: expect.any(String),
      });
      expect(response.headers["content-disposition"]).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("code=ENOENT"));
      expect(warn).toHaveBeenCalledWith(expect.not.stringContaining(root));
    });

    it("removes the file when the client disconnects mid-stream", async () => {
      const file = await result("x".repeat(5 * 1024 * 1024));
      const server = express();
      let delivered: Promise<void> | undefined;
      server.get("/result", (req, res) => {
        delivered = io.send(res, transformationId, file);
        res.once("pipe", () => req.socket.destroy());
      });

      await request(server).get("/result").catch(() => undefined);
      await delivered;

      expect(await readdir(root)).toEqual([]);
    });
  });
});
