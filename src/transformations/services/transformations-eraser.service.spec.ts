import { Logger } from "@nestjs/common";
import { QueryFailedError } from "typeorm";

jest.mock("@nestjs/typeorm", () => ({ InjectRepository: () => () => undefined }));

import { DeletionEraserRegistry } from "../../users/services/deletion-eraser-registry.service";
import { TRANSFORMATIONS_ERASER, TransformationsEraser } from "./transformations-eraser.service";

const userId = "5d2f0f7a-3b8e-4c1d-9f6a-7e2b1c0d4a55";
const jobId = "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d";

describe("TransformationsEraser", () => {
  let repository: { delete: jest.Mock };
  let registry: DeletionEraserRegistry;
  let eraser: TransformationsEraser;
  let log: jest.SpyInstance;
  let error: jest.SpyInstance;

  beforeAll(() => {
    log = jest.spyOn(Logger.prototype, "log").mockImplementation();
    error = jest.spyOn(Logger.prototype, "error").mockImplementation();
  });

  afterAll(() => jest.restoreAllMocks());

  beforeEach(() => {
    repository = { delete: jest.fn().mockResolvedValue({ affected: 3 }) };
    registry = new DeletionEraserRegistry();
    eraser = new TransformationsEraser(repository as never, registry);
    log.mockClear();
    error.mockClear();
  });

  it("registers itself under the transformations name", () => {
    eraser.onModuleInit();

    expect(eraser.name).toBe(TRANSFORMATIONS_ERASER);
    expect(registry.has(TRANSFORMATIONS_ERASER)).toBe(true);
  });

  it("deletes the whole history of the user", async () => {
    await expect(eraser.eraseUserData(userId, jobId)).resolves.toEqual({ status: "succeeded" });

    expect(repository.delete).toHaveBeenCalledWith({ userId });
    expect(log).toHaveBeenCalledWith(
      `Transformations erased deletionJobId=${jobId} userId=${userId} history=3`,
    );
  });

  it("succeeds again when nothing is left", async () => {
    repository.delete.mockResolvedValue({ affected: 0 });

    await expect(eraser.eraseUserData(userId, jobId)).resolves.toEqual({ status: "succeeded" });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("history=0"));
  });

  it("treats an unknown affected count as zero", async () => {
    repository.delete.mockResolvedValue({});

    await eraser.eraseUserData(userId, jobId);

    expect(log).toHaveBeenCalledWith(expect.stringContaining("history=0"));
  });

  it("asks for a retry when the database fails and logs only the code", async () => {
    const driverError = Object.assign(new Error("relation secret_table does not exist"), {
      code: "57P01",
    });
    repository.delete.mockRejectedValue(new QueryFailedError("DELETE ...", [], driverError));

    await expect(eraser.eraseUserData(userId, jobId)).resolves.toEqual({
      status: "retryable_failure",
      code: "transformations_unavailable",
    });
    expect(error).toHaveBeenCalledWith(
      `Transformations erase failed deletionJobId=${jobId} userId=${userId} code=57P01`,
    );
  });
});
