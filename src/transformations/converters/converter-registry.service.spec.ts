import type { TransformationType } from "../entities/transformation.entity";
import type { Converter } from "./converter";
import { ConverterRegistry } from "./converter-registry.service";

function converter(type: TransformationType, source: string, target: string): Converter {
  return {
    type,
    source,
    target,
    convert: jest.fn(),
  };
}

describe("ConverterRegistry", () => {
  let registry: ConverterRegistry;

  beforeEach(() => {
    registry = new ConverterRegistry();
  });

  it("finds registered converter by type and direction", () => {
    const csvToJson = converter("file", "csv", "json");
    const jsonToCsv = converter("file", "json", "csv");
    registry.register(csvToJson);
    registry.register(jsonToCsv);

    expect(registry.find("file", "csv", "json")).toBe(csvToJson);
    expect(registry.find("file", "json", "csv")).toBe(jsonToCsv);
  });

  it("returns undefined for unknown direction", () => {
    registry.register(converter("file", "csv", "json"));

    expect(registry.find("file", "csv", "xml")).toBeUndefined();
    expect(registry.find("file", "json", "csv")).toBeUndefined();
  });

  it("separates directions by transformation type", () => {
    registry.register(converter("image", "png", "jpeg"));

    expect(registry.find("file", "png", "jpeg")).toBeUndefined();
    expect(registry.find("image", "png", "jpeg")).toBeDefined();
  });

  it("rejects duplicate registration of the same direction", () => {
    registry.register(converter("file", "csv", "json"));

    expect(() => registry.register(converter("file", "csv", "json"))).toThrow(
      "Converter file:csv->json is already registered",
    );
  });

  it("allows the same pair for different types", () => {
    registry.register(converter("file", "svg", "png"));

    expect(() => registry.register(converter("image", "svg", "png"))).not.toThrow();
  });

  it("lists sorted directions of the requested type only", () => {
    registry.register(converter("file", "yaml", "json"));
    registry.register(converter("file", "csv", "xml"));
    registry.register(converter("file", "csv", "json"));
    registry.register(converter("image", "png", "webp"));

    expect(registry.directions("file")).toEqual([
      { source: "csv", target: "json" },
      { source: "csv", target: "xml" },
      { source: "yaml", target: "json" },
    ]);
    expect(registry.directions("image")).toEqual([{ source: "png", target: "webp" }]);
  });

  it("lists no directions when nothing is registered", () => {
    expect(registry.directions("file")).toEqual([]);
  });
});
