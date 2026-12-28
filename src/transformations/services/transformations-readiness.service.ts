import { Injectable } from "@nestjs/common";
import { TempAreaService } from "./temp-area.service";
import { TransformationsBootstrapService } from "./transformations-bootstrap.service";

@Injectable()
export class TransformationsReadinessService {
  constructor(
    private readonly bootstrap: TransformationsBootstrapService,
    private readonly temp: TempAreaService,
  ) {}

  public async checkReady(): Promise<boolean> {
    const [permissions, temp] = await Promise.all([
      this.bootstrap.checkReady(),
      this.temp.ready(),
    ]);
    return permissions && temp;
  }
}
