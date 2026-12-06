import { DeletionEraserRegistry } from "./deletion-eraser-registry.service";
import type { UserDataEraser } from "../helpers/user-data-eraser";

const eraser = (name: string): UserDataEraser => ({
  name,
  eraseUserData: jest.fn(),
});

describe("DeletionEraserRegistry", () => {
  it("returns registered erasers in registration order", () => {
    const registry = new DeletionEraserRegistry();
    const photo = eraser("profile_photo");
    const files = eraser("transformations");

    registry.register(photo);
    registry.register(files);

    expect(registry.all()).toEqual([photo, files]);
    expect(registry.has("transformations")).toBe(true);
    expect(registry.has("unknown")).toBe(false);
  });

  it("refuses a second eraser with the same name", () => {
    const registry = new DeletionEraserRegistry();
    registry.register(eraser("profile_photo"));

    expect(() => registry.register(eraser("profile_photo"))).toThrow(
      "User data eraser profile_photo is already registered",
    );
  });
});
