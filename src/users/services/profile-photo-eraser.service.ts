import { Inject, Injectable, OnModuleInit } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import { User } from "../entities/user.entity";
import { PHOTO_STORAGE } from "../../storage/photo-storage";
import type { PhotoStorage } from "../../storage/photo-storage";
import { ERASE_SUCCEEDED, type EraseResult, type UserDataEraser } from "../helpers/user-data-eraser";
import { DeletionEraserRegistry } from "./deletion-eraser-registry.service";

export const PROFILE_PHOTO_ERASER = "profile_photo";

@Injectable()
export class ProfilePhotoEraser implements UserDataEraser, OnModuleInit {
  public readonly name = PROFILE_PHOTO_ERASER;

  constructor(
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @Inject(PHOTO_STORAGE)
    private readonly photoStorage: PhotoStorage,
    private readonly registry: DeletionEraserRegistry,
  ) {}

  public onModuleInit() {
    this.registry.register(this);
  }

  public async eraseUserData(userId: string): Promise<EraseResult> {
    const user = await this.userRepository.findOne({
      where: { id: userId },
      select: { id: true, photoKey: true },
    });
    if (!user?.photoKey) {
      return ERASE_SUCCEEDED;
    }

    const result = await this.photoStorage.delete(user.photoKey);
    return result.status === "unavailable"
      ? { status: "retryable_failure", code: "photo_storage_unavailable" }
      : ERASE_SUCCEEDED;
  }
}
