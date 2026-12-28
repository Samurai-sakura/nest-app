import { Logger } from "@nestjs/common";
import { mkdtemp, readdir, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { pipeline } from "stream/promises";

jest.mock("@nestjs/config", () => ({ ConfigService: class {} }));
jest.mock("@nestjs/schedule", () => ({ Interval: () => () => undefined }));
jest.mock("@nestjs/typeorm", () => ({ InjectRepository: () => () => undefined }));

import type { Converter, ConvertResult } from "../converters/converter";
import { ConverterRegistry } from "../converters/converter-registry.service";
import { ConverterRunner } from "./converter-runner.service";
import { TempAreaService } from "./temp-area.service";
import type {
  TransformationAttempt,
  TransformationHistoryService,
} from "./transformation-history.service";
import {
  historyFormat,
  TransformationRequest,
  TransformationService,
} from "./transformation.service";

const userId = "5d2f0f7a-3b8e-4c1d-9f6a-7e2b1c0d4a55";

const uppercase: Converter = {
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
};

function converterReturning(result: ConvertResult | (() => Promise<ConvertResult>)): Converter {
  return {
    type: "file",
    source: "txt",
    target: "fail",
    async convert(_input, output) {
      output.write("partial");
      return typeof result === "function" ? result() : result;
    },
  };
}

describe("TransformationService", () => {
  let base: string;
  let root: string;
  let inputPath: string;
  let temp: TempAreaService;
  let registry: ConverterRegistry;
  let recorded: TransformationAttempt[];
  let history: { record: jest.Mock };
  let service: TransformationService;
  let log: jest.SpyInstance;
  let warn: jest.SpyInstance;

  beforeAll(() => {
    log = jest.spyOn(Logger.prototype, "log").mockImplementation();
    warn = jest.spyOn(Logger.prototype, "warn").mockImplementation();
    jest.spyOn(Logger.prototype, "error").mockImplementation();
  });

  afterAll(() => jest.restoreAllMocks());

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "transformation-service-"));
    root = join(base, "area");
    temp = new TempAreaService({ get: (key: string) => (key === "TRANSFORM_TMP_DIR" ? root : undefined) } as any);
    await temp.onModuleInit();
    inputPath = temp.allocate();
    await writeFile(inputPath, "hello");

    registry = new ConverterRegistry();
    registry.register(uppercase);

    recorded = [];
    history = {
      record: jest.fn(async (attempt: TransformationAttempt) => {
        recorded.push(attempt);
        return "recorded";
      }),
    };
    service = new TransformationService(
      registry,
      new ConverterRunner(),
      temp,
      history as unknown as TransformationHistoryService,
    );
    log.mockClear();
    warn.mockClear();
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  function request(overrides: Partial<TransformationRequest> = {}): TransformationRequest {
    return {
      userId,
      type: "file",
      inputPath,
      inputSize: 5,
      sourceFormat: "txt",
      targetFormat: "upper",
      params: {},
      limits: { timeoutMs: 1_000, maxOutputBytes: 1_024 },
      ...overrides,
    };
  }

  describe("run", () => {
    it("returns the whole result, records success and removes the input", async () => {
      const outcome = await service.run(request());

      expect(outcome).toEqual({
        status: "success",
        transformationId: expect.any(String),
        file: { path: expect.any(String), contentType: "text/plain", extension: "txt", size: 5 },
      });
      if (outcome.status !== "success") throw new Error("expected success");
      expect(await readFile(outcome.file.path, "utf8")).toBe("HELLO");
      expect(await readdir(root)).toEqual([outcome.file.path.split("/").pop()]);

      expect(recorded).toEqual([
        {
          id: outcome.transformationId,
          userId,
          type: "file",
          sourceFormat: "txt",
          targetFormat: "upper",
          status: "success",
          inputSize: 5,
          outputSize: 5,
          durationMs: expect.any(Number),
          errorCode: null,
          createdAt: expect.any(Date),
          completedAt: expect.any(Date),
        },
      ]);
      const [attempt] = recorded;
      expect(attempt.completedAt.getTime() - attempt.createdAt.getTime()).toBe(attempt.durationMs);
    });

    it("records a converter error and removes input and partial output", async () => {
      registry.register(converterReturning({ status: "error", code: "invalid_input" }));

      const outcome = await service.run(request({ targetFormat: "fail" }));

      expect(outcome).toEqual({
        status: "error",
        transformationId: recorded[0].id,
        code: "invalid_input",
      });
      expect(recorded[0]).toMatchObject({ status: "error", outputSize: null, errorCode: "invalid_input" });
      expect(await readdir(root)).toEqual([]);
    });

    it("records a timeout and removes temporary files", async () => {
      registry.register(converterReturning(() => new Promise(() => undefined)));

      const outcome = await service.run(
        request({ targetFormat: "fail", limits: { timeoutMs: 20, maxOutputBytes: 1_024 } }),
      );

      expect(outcome).toMatchObject({ status: "error", code: "timeout" });
      expect(recorded[0]).toMatchObject({ status: "error", errorCode: "timeout" });
      expect(await readdir(root)).toEqual([]);
    });

    it("records output_too_large and removes temporary files", async () => {
      const outcome = await service.run(request({ limits: { timeoutMs: 1_000, maxOutputBytes: 2 } }));

      expect(outcome).toMatchObject({ status: "error", code: "output_too_large" });
      expect(await readdir(root)).toEqual([]);
    });

    it("records unsupported_format for an unknown direction without calling a converter", async () => {
      const outcome = await service.run(request({ targetFormat: "pdf" }));

      expect(outcome).toMatchObject({ status: "error", code: "unsupported_format" });
      expect(recorded[0]).toMatchObject({ sourceFormat: "txt", targetFormat: "pdf" });
      expect(await readdir(root)).toEqual([]);
    });

    it("records unsupported_format when the source format was not detected", async () => {
      const outcome = await service.run(request({ sourceFormat: null }));

      expect(outcome).toMatchObject({ status: "error", code: "unsupported_format" });
      expect(recorded[0].sourceFormat).toBe("unknown");
    });

    it("returns temp_unavailable when the temp area is not ready", async () => {
      jest.spyOn(temp, "ready").mockResolvedValueOnce(false);

      const outcome = await service.run(request());

      expect(outcome).toMatchObject({ status: "error", code: "temp_unavailable" });
      expect(recorded[0].errorCode).toBe("temp_unavailable");
      expect(await readdir(root)).toEqual([]);
    });

    it("returns history_unavailable and deletes the result when history cannot be written", async () => {
      history.record.mockResolvedValueOnce("unavailable");

      const outcome = await service.run(request());

      expect(outcome).toMatchObject({ status: "error", code: "history_unavailable" });
      expect(await readdir(root)).toEqual([]);
    });

    it("returns history_unavailable for a failed attempt that cannot be recorded", async () => {
      history.record.mockResolvedValueOnce("unavailable");

      const outcome = await service.run(request({ targetFormat: "pdf" }));

      expect(outcome).toMatchObject({ status: "error", code: "history_unavailable" });
    });

    it("removes the input even when history throws unexpectedly", async () => {
      history.record.mockRejectedValueOnce(new Error("bug"));

      await expect(service.run(request())).rejects.toThrow("bug");
      expect(await readdir(root)).not.toContain(inputPath.split("/").pop());
    });

    it("writes one audit line with safe fields only", async () => {
      registry.register(converterReturning({ status: "error", code: "invalid_input" }));

      const outcome = await service.run(request({ targetFormat: "fail" }));

      expect(warn).toHaveBeenCalledTimes(1);
      const line = warn.mock.calls[0][0] as string;
      expect(line).toBe(
        `Transformation failed transformationId=${outcome.transformationId} userId=${userId} type=file source=txt target=fail inputSize=5 outputSize=- durationMs=${recorded[0].durationMs} result=error errorCode=invalid_input`,
      );
      expect(line).not.toContain(base);
    });

    it("logs success at info level", async () => {
      await service.run(request());

      expect(log).toHaveBeenCalledWith(expect.stringMatching(/^Transformation completed .* result=success$/));
      expect(warn).not.toHaveBeenCalled();
    });
  });

  describe("reject", () => {
    it("records a validation failure and removes the uploaded file", async () => {
      const startedAt = new Date(Date.now() - 5);

      const outcome = await service.reject({
        userId,
        type: "file",
        inputPath,
        inputSize: 5,
        sourceFormat: null,
        targetFormat: "json",
        code: "invalid_params",
        startedAt,
      });

      expect(outcome).toMatchObject({ status: "error", code: "invalid_params" });
      expect(recorded[0]).toMatchObject({
        sourceFormat: "unknown",
        targetFormat: "json",
        status: "error",
        inputSize: 5,
        outputSize: null,
        errorCode: "invalid_params",
        createdAt: startedAt,
      });
      expect(recorded[0].durationMs).toBeGreaterThanOrEqual(0);
      expect(await readdir(root)).toEqual([]);
    });

    it("records a missing file without an input path", async () => {
      const outcome = await service.reject({
        userId,
        type: "image",
        inputSize: 0,
        sourceFormat: null,
        targetFormat: null,
        code: "missing_file",
        startedAt: new Date(),
      });

      expect(outcome).toMatchObject({ status: "error", code: "missing_file" });
      expect(recorded[0]).toMatchObject({ type: "image", targetFormat: "unknown", inputSize: 0 });
    });

    it("never records a negative duration when the clock moves back", async () => {
      await service.reject({
        userId,
        type: "file",
        inputSize: 0,
        sourceFormat: null,
        targetFormat: null,
        code: "missing_file",
        startedAt: new Date(Date.now() + 60_000),
      });

      expect(recorded[0].durationMs).toBe(0);
      expect(recorded[0].completedAt.getTime()).toBe(recorded[0].createdAt.getTime());
    });
  });

  describe("historyFormat", () => {
    it.each([
      ["csv", "csv"],
      ["svg+xml", "svg+xml"],
      ["x".repeat(20), "x".repeat(20)],
      ["x".repeat(21), "unknown"],
      ["CSV", "unknown"],
      ["../etc", "unknown"],
      ["", "unknown"],
      [null, "unknown"],
    ])("stores %p as %p", (value, expected) => {
      expect(historyFormat(value)).toBe(expected);
    });
  });
});
