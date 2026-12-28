import { Logger } from "@nestjs/common";
import { QueryFailedError } from "typeorm";

jest.mock("@nestjs/typeorm", () => ({ InjectRepository: () => () => undefined }));

import { encodeHistoryCursor } from "../helpers/history-cursor";
import type { Transformation } from "../entities/transformation.entity";
import {
  TransformationAttempt,
  TransformationHistoryService,
} from "./transformation-history.service";

const userId = "5d2f0f7a-3b8e-4c1d-9f6a-7e2b1c0d4a55";

function attempt(overrides: Partial<TransformationAttempt> = {}): TransformationAttempt {
  return {
    id: "0b6c3c1e-8f3a-4c55-9a7e-2f1d4b9e7a10",
    userId,
    type: "file",
    sourceFormat: "csv",
    targetFormat: "json",
    status: "success",
    inputSize: 120,
    outputSize: 240,
    durationMs: 15,
    errorCode: null,
    createdAt: new Date("2026-12-22T10:00:00.000Z"),
    completedAt: new Date("2026-12-22T10:00:00.015Z"),
    ...overrides,
  };
}

function row(index: number): Transformation {
  return {
    ...attempt(),
    id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    createdAt: new Date(Date.UTC(2026, 11, 22, 10, 0, index)),
  } as Transformation;
}

function queryBuilder(result: Promise<Transformation[]>) {
  const builder = {
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    addOrderBy: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    getMany: jest.fn().mockReturnValue(result),
  };
  return builder;
}

describe("TransformationHistoryService", () => {
  let repository: { insert: jest.Mock; createQueryBuilder: jest.Mock };
  let service: TransformationHistoryService;
  let error: jest.SpyInstance;

  beforeAll(() => {
    error = jest.spyOn(Logger.prototype, "error").mockImplementation();
  });

  afterAll(() => jest.restoreAllMocks());

  beforeEach(() => {
    repository = { insert: jest.fn().mockResolvedValue(undefined), createQueryBuilder: jest.fn() };
    service = new TransformationHistoryService(repository as never);
    error.mockClear();
  });

  describe("record", () => {
    it("inserts exactly the attempt fields", async () => {
      const value = attempt();

      await expect(service.record(value)).resolves.toBe("recorded");
      expect(repository.insert).toHaveBeenCalledWith(value);
    });

    it("records a failed attempt with its error code", async () => {
      const value = attempt({ status: "error", outputSize: null, errorCode: "invalid_input" });

      await expect(service.record(value)).resolves.toBe("recorded");
      expect(repository.insert).toHaveBeenCalledWith(value);
    });

    it("reports unavailable on a database error and logs only the code", async () => {
      const driverError = Object.assign(new Error("password authentication failed for db_user"), {
        code: "28P01",
      });
      repository.insert.mockRejectedValue(new QueryFailedError("INSERT ...", [], driverError));

      await expect(service.record(attempt())).resolves.toBe("unavailable");
      expect(error).toHaveBeenCalledWith(
        "Transformation history write failed transformationId=0b6c3c1e-8f3a-4c55-9a7e-2f1d4b9e7a10 code=28P01",
      );
    });

    it("reports unavailable on a connection error without a code", async () => {
      repository.insert.mockRejectedValue(new Error("Connection terminated"));

      await expect(service.record(attempt())).resolves.toBe("unavailable");
      expect(error).toHaveBeenCalledWith(expect.stringContaining("code=unknown"));
    });
  });

  describe("listForUser", () => {
    it("returns the first page newest first with a cursor when more rows exist", async () => {
      const rows = [row(3), row(2), row(1)];
      const builder = queryBuilder(Promise.resolve(rows));
      repository.createQueryBuilder.mockReturnValue(builder);

      const page = await service.listForUser(userId, 2);

      expect(page).toEqual({
        status: "ok",
        items: [rows[0], rows[1]],
        nextCursor: encodeHistoryCursor(rows[1]),
      });
      expect(builder.where).toHaveBeenCalledWith("t.user_id = :userId", { userId });
      expect(builder.orderBy).toHaveBeenCalledWith("t.created_at", "DESC");
      expect(builder.addOrderBy).toHaveBeenCalledWith("t.id", "DESC");
      expect(builder.limit).toHaveBeenCalledWith(3);
      expect(builder.andWhere).not.toHaveBeenCalled();
    });

    it("returns no cursor on the last page", async () => {
      const rows = [row(2), row(1)];
      repository.createQueryBuilder.mockReturnValue(queryBuilder(Promise.resolve(rows)));

      await expect(service.listForUser(userId, 2)).resolves.toEqual({
        status: "ok",
        items: rows,
        nextCursor: null,
      });
    });

    it("returns an empty page for a user without history", async () => {
      repository.createQueryBuilder.mockReturnValue(queryBuilder(Promise.resolve([])));

      await expect(service.listForUser(userId, 20)).resolves.toEqual({
        status: "ok",
        items: [],
        nextCursor: null,
      });
    });

    it("continues after the cursor position", async () => {
      const builder = queryBuilder(Promise.resolve([row(1)]));
      repository.createQueryBuilder.mockReturnValue(builder);
      const cursor = encodeHistoryCursor(row(2));

      await service.listForUser(userId, 2, cursor);

      expect(builder.andWhere).toHaveBeenCalledWith("(t.created_at, t.id) < (:createdAt, :id)", {
        createdAt: row(2).createdAt,
        id: row(2).id,
      });
    });

    it("rejects a malformed cursor without querying", async () => {
      await expect(service.listForUser(userId, 2, "garbage!")).resolves.toEqual({
        status: "invalid_cursor",
      });
      expect(repository.createQueryBuilder).not.toHaveBeenCalled();
    });

    it("reports unavailable when the query fails", async () => {
      const driverError = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      repository.createQueryBuilder.mockReturnValue(queryBuilder(Promise.reject(driverError)));

      await expect(service.listForUser(userId, 2)).resolves.toEqual({ status: "unavailable" });
      expect(error).toHaveBeenCalledWith("Transformation history read failed code=ECONNREFUSED");
    });
  });
});
