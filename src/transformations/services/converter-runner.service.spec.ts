import { Logger } from "@nestjs/common";
import { mkdtemp, readFile, readdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import type { Readable, Writable } from "stream";
import { pipeline } from "stream/promises";
import type { Converter, ConvertContext, ConvertResult } from "../converters/converter";
import { ConverterRunner, RunLimits } from "./converter-runner.service";

type ConvertFn = (input: Readable, output: Writable, context: ConvertContext) => Promise<ConvertResult>;

function converter(convert: ConvertFn): Converter {
  return { type: "file", source: "txt", target: "upper", convert };
}

const ok: ConvertResult = { status: "ok", contentType: "text/plain", extension: "txt", size: 0 };

const uppercase = converter(async (input, output) => {
  await pipeline(
    input,
    async function* (source) {
      for await (const chunk of source) {
        yield Buffer.from(String(chunk).toUpperCase());
      }
    },
    output,
  );
  return ok;
});

describe("ConverterRunner", () => {
  const runner = new ConverterRunner();
  const limits: RunLimits = { timeoutMs: 1_000, maxOutputBytes: 1_024 };
  let dir: string;
  let inputPath: string;
  let outputPath: string;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;

  beforeAll(() => {
    warn = jest.spyOn(Logger.prototype, "warn").mockImplementation();
    error = jest.spyOn(Logger.prototype, "error").mockImplementation();
  });

  afterAll(() => jest.restoreAllMocks());

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "converter-runner-"));
    inputPath = join(dir, "input");
    outputPath = join(dir, "output");
    await writeFile(inputPath, "hello world");
    warn.mockClear();
    error.mockClear();
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function run(target: Converter, overrides: Partial<RunLimits> = {}, params: unknown = {}) {
    return runner.run({
      converter: target,
      inputPath,
      outputPath,
      params,
      limits: { ...limits, ...overrides },
    });
  }

  it("writes the whole result and reports the measured size", async () => {
    await expect(run(uppercase)).resolves.toEqual({
      status: "ok",
      contentType: "text/plain",
      extension: "txt",
      size: 11,
    });
    expect(await readFile(outputPath, "utf8")).toBe("HELLO WORLD");
  });

  it("passes params, limit and abort signal to the converter", async () => {
    const convert = jest.fn<Promise<ConvertResult>, Parameters<ConvertFn>>(async (_input, output) => {
      output.end();
      return ok;
    });

    await run(converter(convert), { maxOutputBytes: 64 }, { delimiter: ";" });

    expect(convert.mock.calls[0][2]).toEqual({
      params: { delimiter: ";" },
      maxOutputBytes: 64,
      signal: expect.any(AbortSignal),
    });
  });

  it("ends the output when the converter forgets to", async () => {
    const forgetful = converter(async (_input, output) => {
      output.write("partial");
      return ok;
    });

    await expect(run(forgetful)).resolves.toMatchObject({ status: "ok", size: 7 });
    expect(await readFile(outputPath, "utf8")).toBe("partial");
  });

  it("returns the converter error code as is", async () => {
    const rejecting = converter(async () => ({ status: "error", code: "invalid_input" }));

    await expect(run(rejecting)).resolves.toEqual({ status: "error", code: "invalid_input" });
  });

  it("maps a thrown library error to invalid_input without leaking its message", async () => {
    const throwing = converter(async () => {
      throw new SyntaxError("Unexpected token at secret.csv line 3");
    });

    await expect(run(throwing)).resolves.toEqual({ status: "error", code: "invalid_input" });
    expect(warn).toHaveBeenCalledWith("Converter failed direction=file:txt->upper error=SyntaxError");
  });

  it("maps a filesystem error to temp_unavailable", async () => {
    await rm(inputPath);

    await expect(run(uppercase)).resolves.toEqual({ status: "error", code: "temp_unavailable" });
    expect(error).toHaveBeenCalledWith(expect.stringContaining("code=ENOENT"));
    expect(error).toHaveBeenCalledWith(expect.not.stringContaining(dir));
  });

  it("refuses to overwrite an existing output file", async () => {
    await writeFile(outputPath, "previous");

    await expect(run(uppercase)).resolves.toEqual({ status: "error", code: "temp_unavailable" });
    expect(await readFile(outputPath, "utf8")).toBe("previous");
  });

  it("stops a converter that streams more than the output limit", async () => {
    await expect(run(uppercase, { maxOutputBytes: 5 })).resolves.toEqual({
      status: "error",
      code: "output_too_large",
    });
  });

  it("rejects an oversized result even if the converter claims success", async () => {
    const careless = converter(async (_input, output) => {
      output.on("error", () => undefined);
      output.write(Buffer.alloc(10));
      return ok;
    });

    await expect(run(careless, { maxOutputBytes: 5 })).resolves.toEqual({
      status: "error",
      code: "output_too_large",
    });
  });

  it("accepts a result exactly at the output limit", async () => {
    await expect(run(uppercase, { maxOutputBytes: 11 })).resolves.toMatchObject({
      status: "ok",
      size: 11,
    });
  });

  it("times out and aborts the converter", async () => {
    let signal: AbortSignal | undefined;
    const slow = converter(
      (_input, _output, context) =>
        new Promise((resolve) => {
          signal = context.signal;
          context.signal.addEventListener("abort", () =>
            resolve({ status: "error", code: "invalid_input" }),
          );
        }),
    );

    await expect(run(slow, { timeoutMs: 20 })).resolves.toEqual({ status: "error", code: "timeout" });
    expect(signal?.aborted).toBe(true);
  });

  it("times out a converter that ignores the abort signal", async () => {
    const stuck = converter(() => new Promise(() => undefined));

    await expect(run(stuck, { timeoutMs: 20 })).resolves.toEqual({ status: "error", code: "timeout" });
  });

  it("destroys both streams after a failure", async () => {
    let input: Readable | undefined;
    let output: Writable | undefined;
    const throwing = converter(async (source, target) => {
      input = source;
      output = target;
      target.on("error", () => undefined);
      target.write("half");
      throw new Error("boom");
    });

    await expect(run(throwing)).resolves.toEqual({ status: "error", code: "invalid_input" });

    expect(input?.destroyed).toBe(true);
    expect(output?.destroyed).toBe(true);
  });

  it("closes the input after success", async () => {
    let input: Readable | undefined;
    const copying = converter(async (source, target) => {
      input = source;
      await pipeline(source, target);
      return ok;
    });

    await run(copying);

    expect(input?.destroyed).toBe(true);
    expect(await readdir(dir)).toEqual(["input", "output"]);
  });
});
