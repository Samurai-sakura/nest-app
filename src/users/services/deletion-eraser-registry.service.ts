import { Injectable } from "@nestjs/common";
import type { UserDataEraser } from "../helpers/user-data-eraser";

@Injectable()
export class DeletionEraserRegistry {
  private readonly erasers = new Map<string, UserDataEraser>();

  public register(eraser: UserDataEraser) {
    if (this.erasers.has(eraser.name)) {
      throw new Error(`User data eraser ${eraser.name} is already registered`);
    }
    this.erasers.set(eraser.name, eraser);
  }

  public has(name: string) {
    return this.erasers.has(name);
  }

  public all(): UserDataEraser[] {
    return [...this.erasers.values()];
  }
}
