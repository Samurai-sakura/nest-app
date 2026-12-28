import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Interval } from "@nestjs/schedule";
import { randomUUID } from "crypto";
import { constants } from "fs";
import { access, mkdir, readdir, rm, stat } from "fs/promises";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";

export const DEFAULT_TEMP_DIR = join(tmpdir(), "backend-app-transformations");
export const DEFAULT_TEMP_MAX_AGE_MINUTES = 30;
const SWEEP_INTERVAL_MS = 5 * 60_000;
const MISSING_CODES = new Set(["ENOENT", "ENOTDIR"]);

export type TempRemoveResult = "removed" | "not_found" | "failed";

@Injectable()
export class TempAreaService implements OnModuleInit {
  private readonly logger = new Logger(TempAreaService.name);
  private readonly root: string;
  private readonly maxAgeMs: number;
  private sweeping = false;

  constructor(config: ConfigService) {
    this.root = resolve(config.get<string>("TRANSFORM_TMP_DIR") || DEFAULT_TEMP_DIR);
    const minutes = Number(config.get<string>("TRANSFORM_TMP_MAX_AGE_MINUTES"));
    this.maxAgeMs = (minutes > 0 ? minutes : DEFAULT_TEMP_MAX_AGE_MINUTES) * 60_000;
  }

  public async onModuleInit() {
    try {
      await mkdir(this.root, { recursive: true, mode: 0o700 });
    } catch (error) {
      this.logger.error(`Temp area unavailable operation=init code=${codeOf(error)}`);
    }
  }

  public get directory() {
    return this.root;
  }

  public async ready(): Promise<boolean> {
    try {
      await access(this.root, constants.R_OK | constants.W_OK);
      return true;
    } catch (error) {
      this.logger.error(`Temp area unavailable operation=access code=${codeOf(error)}`);
      return false;
    }
  }

  public allocate(): string {
    return join(this.root, randomUUID());
  }

  public async remove(path: string): Promise<TempRemoveResult> {
    if (!this.owns(path)) {
      this.logger.warn("Temp area rejected operation=remove reason=outside_root");
      return "failed";
    }
    try {
      await stat(path);
    } catch (error) {
      if (MISSING_CODES.has(codeOf(error))) return "not_found";
      this.logger.error(`Temp area remove failed code=${codeOf(error)}`);
      return "failed";
    }
    try {
      await rm(path, { force: true, recursive: true });
      return "removed";
    } catch (error) {
      this.logger.error(`Temp area remove failed code=${codeOf(error)}`);
      return "failed";
    }
  }

  public async removeAll(paths: Iterable<string>): Promise<void> {
    await Promise.all([...paths].map((path) => this.remove(path)));
  }

  @Interval("transform-temp-sweep", SWEEP_INTERVAL_MS)
  public async sweep(now = Date.now()): Promise<number> {
    if (this.sweeping) return 0;
    this.sweeping = true;
    let removed = 0;
    let failed = 0;
    try {
      for (const name of await readdir(this.root)) {
        const path = join(this.root, name);
        const info = await stat(path).catch(() => null);
        if (!info || now - info.mtimeMs < this.maxAgeMs) continue;
        if ((await this.remove(path)) === "failed") {
          failed++;
        } else {
          removed++;
        }
      }
      if (removed > 0 || failed > 0) {
        this.logger.log(`Temp area sweep completed removed=${removed} failed=${failed}`);
      }
    } catch (error) {
      this.logger.error(`Temp area sweep failed code=${codeOf(error)}`);
    } finally {
      this.sweeping = false;
    }
    return removed;
  }

  private owns(path: string) {
    return dirname(resolve(path)) === this.root;
  }
}

function codeOf(error: unknown) {
  return (error as { code?: string }).code ?? "unknown";
}
