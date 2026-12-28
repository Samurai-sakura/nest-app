jest.mock("./temp-area.service", () => ({ TempAreaService: class {} }));
jest.mock("./transformations-bootstrap.service", () => ({
  TransformationsBootstrapService: class {},
}));

import { TransformationsReadinessService } from "./transformations-readiness.service";

describe("TransformationsReadinessService", () => {
  it.each([
    [true, true, true],
    [false, true, false],
    [true, false, false],
    [false, false, false],
  ])("permissions=%p temp=%p gives ready=%p", async (permissions, temp, ready) => {
    const bootstrap = { checkReady: jest.fn().mockResolvedValue(permissions) };
    const area = { ready: jest.fn().mockResolvedValue(temp) };
    const service = new TransformationsReadinessService(bootstrap as never, area as never);

    await expect(service.checkReady()).resolves.toBe(ready);
    expect(bootstrap.checkReady).toHaveBeenCalledTimes(1);
    expect(area.ready).toHaveBeenCalledTimes(1);
  });
});
