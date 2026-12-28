import { HttpException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";

jest.mock("@nestjs/config", () => ({ ConfigService: class {} }));
jest.mock("@nestjs/typeorm", () => ({ InjectRepository: () => () => undefined }));
jest.mock("../services/transformation-history.service", () => ({
  TransformationHistoryService: class {},
}));

import { PERMISSION_KEY } from "../../access-control/authorization/helpers/route-declaration";
import type { Transformation } from "../entities/transformation.entity";
import { TransformationHistoryController } from "./transformation-history.controller";

const ownerId = "5d2f0f7a-3b8e-4c1d-9f6a-7e2b1c0d4a55";
const targetId = "7c1e2d3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f";

const row = {
  id: "0b6c3c1e-8f3a-4c55-9a7e-2f1d4b9e7a10",
  userId: ownerId,
  type: "image",
  sourceFormat: "png",
  targetFormat: "webp",
  status: "error",
  inputSize: 1_000,
  outputSize: null,
  durationMs: 12,
  errorCode: "timeout",
  createdAt: new Date("2026-12-22T10:00:00.000Z"),
  completedAt: new Date("2026-12-22T10:00:00.012Z"),
} as Transformation;

async function failure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(HttpException);
    const exception = error as HttpException;
    return { status: exception.getStatus(), code: (exception.getResponse() as { code: string }).code };
  }
  throw new Error("expected an HTTP error");
}

describe("TransformationHistoryController", () => {
  let history: { listForUser: jest.Mock };
  let users: { exists: jest.Mock };
  let controller: TransformationHistoryController;

  beforeEach(() => {
    history = {
      listForUser: jest.fn().mockResolvedValue({ status: "ok", items: [row], nextCursor: "next" }),
    };
    users = { exists: jest.fn().mockResolvedValue(true) };
    controller = new TransformationHistoryController(history as never, users as never);
  });

  it("declares history for own history and history_any for another user", () => {
    const reflector = new Reflector();

    expect(reflector.get(PERMISSION_KEY, TransformationHistoryController.prototype.own)).toEqual({
      permission: "transformations",
      action: "history",
    });
    expect(reflector.get(PERMISSION_KEY, TransformationHistoryController.prototype.ofUser)).toEqual({
      permission: "transformations",
      action: "history_any",
    });
  });

  describe("own", () => {
    it("returns the page of the current user as metadata only", async () => {
      await expect(controller.own(ownerId, { limit: "5" })).resolves.toEqual({
        items: [
          {
            id: row.id,
            type: "image",
            sourceFormat: "png",
            targetFormat: "webp",
            status: "error",
            inputSize: 1_000,
            outputSize: null,
            durationMs: 12,
            errorCode: "timeout",
            createdAt: "2026-12-22T10:00:00.000Z",
            completedAt: "2026-12-22T10:00:00.012Z",
          },
        ],
        nextCursor: "next",
      });
      expect(history.listForUser).toHaveBeenCalledWith(ownerId, 5, undefined);
    });

    it("passes the cursor through", async () => {
      await controller.own(ownerId, { cursor: "abc" });

      expect(history.listForUser).toHaveBeenCalledWith(ownerId, 20, "abc");
    });

    it("rejects invalid parameters before reading history", async () => {
      await expect(failure(controller.own(ownerId, { limit: "0" }))).resolves.toEqual({
        status: 400,
        code: "validation_failed",
      });
      expect(history.listForUser).not.toHaveBeenCalled();
    });

    it("maps an invalid cursor to 400", async () => {
      history.listForUser.mockResolvedValue({ status: "invalid_cursor" });

      await expect(failure(controller.own(ownerId, { cursor: "bad" }))).resolves.toEqual({
        status: 400,
        code: "invalid_cursor",
      });
    });

    it("maps unavailable history to 503", async () => {
      history.listForUser.mockResolvedValue({ status: "unavailable" });

      await expect(failure(controller.own(ownerId, {}))).resolves.toEqual({
        status: 503,
        code: "history_unavailable",
      });
    });
  });

  describe("ofUser", () => {
    it("returns the history of the requested user", async () => {
      await controller.ofUser(targetId, { limit: "10" });

      expect(users.exists).toHaveBeenCalledWith({ where: { id: targetId } });
      expect(history.listForUser).toHaveBeenCalledWith(targetId, 10, undefined);
    });

    it("rejects invalid parameters before looking up the user", async () => {
      await expect(failure(controller.ofUser(targetId, { extra: "1" }))).resolves.toEqual({
        status: 400,
        code: "validation_failed",
      });
      expect(users.exists).not.toHaveBeenCalled();
    });

    it("returns 404 for an unknown user", async () => {
      users.exists.mockResolvedValue(false);

      await expect(failure(controller.ofUser(targetId, {}))).resolves.toEqual({
        status: 404,
        code: "user_not_found",
      });
      expect(history.listForUser).not.toHaveBeenCalled();
    });

    it("returns 503 when the user lookup fails", async () => {
      users.exists.mockRejectedValue(new Error("connection terminated"));

      await expect(failure(controller.ofUser(targetId, {}))).resolves.toEqual({
        status: 503,
        code: "users_unavailable",
      });
    });
  });
});
