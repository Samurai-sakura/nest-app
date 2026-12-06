jest.mock("@nestjs/typeorm", () => ({ InjectRepository: () => () => undefined }));

import { ProfilePhotoEraser, PROFILE_PHOTO_ERASER } from "./profile-photo-eraser.service";
import { DeletionEraserRegistry } from "./deletion-eraser-registry.service";

describe("ProfilePhotoEraser", () => {
  let userRepository: { findOne: jest.Mock };
  let photoStorage: { delete: jest.Mock };
  let registry: DeletionEraserRegistry;
  let eraser: ProfilePhotoEraser;

  beforeEach(() => {
    userRepository = {
      findOne: jest.fn().mockResolvedValue({ id: "user-1", photoKey: "photos/secret-key.webp" }),
    };
    photoStorage = { delete: jest.fn().mockResolvedValue({ status: "deleted" }) };
    registry = new DeletionEraserRegistry();
    eraser = new ProfilePhotoEraser(userRepository as any, photoStorage as any, registry);
  });

  it("registers itself on module init", () => {
    eraser.onModuleInit();

    expect(registry.has(PROFILE_PHOTO_ERASER)).toBe(true);
    expect(registry.all()).toEqual([eraser]);
  });

  it("deletes the stored photo object", async () => {
    await expect(eraser.eraseUserData("user-1")).resolves.toEqual({ status: "succeeded" });

    expect(photoStorage.delete).toHaveBeenCalledWith("photos/secret-key.webp");
  });

  it.each([
    ["the user has no photo", { id: "user-1", photoKey: null }],
    ["the user is missing", null],
  ])("succeeds without storage calls when %s", async (_case, user) => {
    userRepository.findOne.mockResolvedValue(user);

    await expect(eraser.eraseUserData("user-1")).resolves.toEqual({ status: "succeeded" });
    expect(photoStorage.delete).not.toHaveBeenCalled();
  });

  it("treats an already deleted object as success", async () => {
    photoStorage.delete.mockResolvedValue({ status: "not_found" });

    await expect(eraser.eraseUserData("user-1")).resolves.toEqual({ status: "succeeded" });
  });

  it("asks for a retry when the storage is unavailable, without the object key", async () => {
    photoStorage.delete.mockResolvedValue({ status: "unavailable" });

    const result = await eraser.eraseUserData("user-1");

    expect(result).toEqual({ status: "retryable_failure", code: "photo_storage_unavailable" });
    expect(JSON.stringify(result)).not.toContain("secret-key");
  });
});
