import { Injectable } from "@nestjs/common";
import type { TransformationType } from "../entities/transformation.entity";
import type { Converter } from "./converter";

export interface Direction {
  source: string;
  target: string;
}

@Injectable()
export class ConverterRegistry {
  private readonly converters = new Map<string, Converter>();

  public register(converter: Converter) {
    const key = directionKey(converter.type, converter.source, converter.target);
    if (this.converters.has(key)) {
      throw new Error(`Converter ${key} is already registered`);
    }
    this.converters.set(key, converter);
  }

  public find(type: TransformationType, source: string, target: string): Converter | undefined {
    return this.converters.get(directionKey(type, source, target));
  }

  public directions(type: TransformationType): Direction[] {
    return [...this.converters.values()]
      .filter((converter) => converter.type === type)
      .map(({ source, target }) => ({ source, target }))
      .sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target));
  }
}

function directionKey(type: TransformationType, source: string, target: string) {
  return `${type}:${source}->${target}`;
}
