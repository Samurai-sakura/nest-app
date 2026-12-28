import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { User } from "../users/entities/user.entity";
import { UsersModule } from "../users/users.module";
import { TransformationHistoryController } from "./controllers/transformation-history.controller";
import { ConverterRegistry } from "./converters/converter-registry.service";
import { Transformation } from "./entities/transformation.entity";
import { ConverterRunner } from "./services/converter-runner.service";
import { TempAreaService } from "./services/temp-area.service";
import { TransformationHistoryService } from "./services/transformation-history.service";
import { TransformationIoService } from "./services/transformation-io.service";
import { TransformationService } from "./services/transformation.service";
import { TransformationsBootstrapService } from "./services/transformations-bootstrap.service";
import { TransformationsEraser } from "./services/transformations-eraser.service";
import { TransformationsReadinessService } from "./services/transformations-readiness.service";

@Module({
  imports: [TypeOrmModule.forFeature([Transformation, User]), UsersModule],
  controllers: [TransformationHistoryController],
  providers: [
    ConverterRegistry,
    ConverterRunner,
    TempAreaService,
    TransformationHistoryService,
    TransformationIoService,
    TransformationService,
    TransformationsBootstrapService,
    TransformationsEraser,
    TransformationsReadinessService,
  ],
  exports: [
    ConverterRegistry,
    TransformationService,
    TransformationIoService,
    TransformationHistoryService,
    TransformationsReadinessService,
  ],
})
export class TransformationsModule {}
