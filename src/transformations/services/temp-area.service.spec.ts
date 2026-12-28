import { Logger } from "@nestjs/common";
import { chmod, mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { basename, dirname, join } from "path";

jest.mock("@nestjs/config", () => ({ ConfigService: class {} }));
jest.mock("@nestjs/schedule", () => ({ Interval: () => () => undefined }));

import { DEFAULT_TEMP_DIR, TempAreaService } from "./temp-area.service";

function service(values: Record<string, string | undefined>) {
  return new TempAreaService({ get: (key: string) => values[key] } as any);
}

describe("TempAreaService", () => {
  let base: string;
  let root: string;
  let temp: TempAreaService;
  let error: jest.SpyInstance;
  let warn: jest.SpyInstance;

  beforeAll(() => {
    error = jest.spyOn(Logger.prototype, "error").mockImplementation();
    warn = jest.spyOn(Logger.prototype, "warn").mockImplementation();
    jest.spyOn(Logger.prototype, "log").mockImplementation();
  });

  afterAll(() => jest.restoreAllMocks());

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "transform-temp-"));
    root = join(base, "area");
    temp = service({ TRANSFORM_TMP_DIR: root, TRANSFORM_TMP_MAX_AGE_MINUTES: "10" });
    await temp.onModuleInit();
    error.mockClear();
    warn.mockClear();
  });

  afterEach(async () => {
    await chmod(root, 0o700).catch(() => undefined);
    await rm(base, { recursive: true, force: true });
  });

  it("creates a private directory on init", async () => {
    const info = await stat(root);
    expect(info.isDirectory()).toBe(true);
    expect(info.mode & 0o777).toBe(0o700);
    expect(temp.directory).toBe(root);
  });

  it("uses the system temp folder by default", () => {
    expect(service({}).directory).toBe(DEFAULT_TEMP_DIR);
  });

  it("logs and survives when the directory cannot be created", async () => {
    const file = join(base, "file");
    await writeFile(file, "x");
    const broken = service({ TRANSFORM_TMP_DIR: join(file, "area") });

    await expect(broken.onModuleInit()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("operation=init"));
    await expect(broken.ready()).resolves.toBe(false);
  });

  it("is ready when the directory is writable", async () => {
    await expect(temp.ready()).resolves.toBe(true);
  });

  it("is not ready when the directory is missing", async () => {
    await rm(root, { recursive: true });

    await expect(temp.ready()).resolves.toBe(false);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("operation=access"));
  });

  it("allocates unique server-generated names inside the area", () => {
    const first = temp.allocate();
    const second = temp.allocate();

    expect(dirname(first)).toBe(root);
    expect(basename(first)).toMatch(/^[0-9a-f-]{36}$/);
    expect(first).not.toBe(second);
  });

  it("removes an allocated file", async () => {
    const path = temp.allocate();
    await writeFile(path, "data");

    await expect(temp.remove(path)).resolves.toBe("removed");
    expect(await readdir(root)).toEqual([]);
  });

  it("removes an allocated directory", async () => {
    const path = temp.allocate();
    await mkdir(path);
    await writeFile(join(path, "part"), "data");

    await expect(temp.remove(path)).resolves.toBe("removed");
    expect(await readdir(root)).toEqual([]);
  });

  it("treats a missing file as already removed", async () => {
    await expect(temp.remove(temp.allocate())).resolves.toBe("not_found");
    expect(error).not.toHaveBeenCalled();
  });

  it("refuses to remove paths outside the area without logging the path", async () => {
    const outside = join(base, "outside");
    await writeFile(outside, "data");

    await expect(temp.remove(outside)).resolves.toBe("failed");
    await expect(temp.remove(join(root, "..", "outside"))).resolves.toBe("failed");
    await expect(stat(outside)).resolves.toBeDefined();
    expect(warn).toHaveBeenCalledWith(expect.not.stringContaining(base));
  });

  it("reports failure when the file cannot be inspected", async () => {
    const path = temp.allocate();
    await writeFile(path, "data");
    await chmod(root, 0o000);

    await expect(temp.remove(path)).resolves.toBe("failed");
    expect(error).toHaveBeenCalledWith(expect.not.stringContaining(path));
  });

  it("removes several paths at once", async () => {
    const paths = [temp.allocate(), temp.allocate()];
    await Promise.all(paths.map((path) => writeFile(path, "data")));

    await temp.removeAll(paths);

    expect(await readdir(root)).toEqual([]);
  });

  describe("sweep", () => {
    const minute = 60_000;

    async function fileAged(ageMinutes: number, now: number) {
      const path = temp.allocate();
      await writeFile(path, "data");
      const time = new Date(now - ageMinutes * minute);
      await utimes(path, time, time);
      return path;
    }

    it("removes only files older than the max age", async () => {
      const now = Date.now();
      const stale = await fileAged(11, now);
      const fresh = await fileAged(5, now);

      await expect(temp.sweep(now)).resolves.toBe(1);

      expect(await readdir(root)).toEqual([basename(fresh)]);
      expect(await readdir(root)).not.toContain(basename(stale));
    });

    it("uses 30 minutes when max age is not configured", async () => {
      const defaults = service({ TRANSFORM_TMP_DIR: root });
      const now = Date.now();
      await fileAged(20, now);
      await fileAged(31, now);

      await expect(defaults.sweep(now)).resolves.toBe(1);
    });

    it("does nothing when the area is empty", async () => {
      await expect(temp.sweep()).resolves.toBe(0);
    });

    it("logs and survives when the area is unreadable", async () => {
      await rm(root, { recursive: true });

      await expect(temp.sweep()).resolves.toBe(0);
      expect(error).toHaveBeenCalledWith(expect.stringContaining("sweep failed"));
    });

    it("skips a sweep while another one is running", async () => {
      const now = Date.now();
      await fileAged(11, now);

      const [first, second] = await Promise.all([temp.sweep(now), temp.sweep(now)]);

      expect(first + second).toBe(1);
      expect(second).toBe(0);
    });
  });
});
