import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import {
  ERASE_SUCCEEDED,
  type EraseResult,
  type UserDataEraser,
} from "../../users/helpers/user-data-eraser";
import { DeletionEraserRegistry } from "../../users/services/deletion-eraser-registry.service";
import { Transformation } from "../entities/transformation.entity";

export const TRANSFORMATIONS_ERASER = "transformations";

@Injectable()
export class TransformationsEraser implements UserDataEraser, OnModuleInit {
  public readonly name = TRANSFORMATIONS_ERASER;
  private readonly logger = new Logger(TransformationsEraser.name);

  constructor(
    @InjectRepository(Transformation)
    private readonly repository: Repository<Transformation>,
    private readonly registry: DeletionEraserRegistry,
  ) {}

  public onModuleInit() {
    this.registry.register(this);
  }

  public async eraseUserData(userId: string, deletionJobId: string): Promise<EraseResult> {
    try {
      const { affected } = await this.repository.delete({ userId });
      this.logger.log(
        `Transformations erased deletionJobId=${deletionJobId} userId=${userId} history=${affected ?? 0}`,
      );
      return ERASE_SUCCEEDED;
    } catch (error) {
      this.logger.error(
        `Transformations erase failed deletionJobId=${deletionJobId} userId=${userId} code=${codeOf(error)}`,
      );
      return { status: "retryable_failure", code: "transformations_unavailable" };
    }
  }
}

function codeOf(error: unknown) {
  const source = (error as { driverError?: unknown })?.driverError ?? error;
  return (source as { code?: string })?.code ?? "unknown";
}
