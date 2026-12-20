// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

import { mapConcurrent } from "./concurrency";

export interface UploadResources {
  upload<T>(work: () => Promise<T>): Promise<T>;
  convert<T>(work: () => Promise<T>): Promise<T>;
  reserve(size: number): Promise<() => void>;
}

export interface UploadPipelineOptions<T, O, G = never> {
  ready: T[];
  encrypted: T[];
  uploadConcurrency: number;
  conversionConcurrency: number;
  maxConversionBytes: number;
  conversionBytes(item: T): number;
  uploadReady(item: T): Promise<void>;
  convert(item: T): Promise<O>;
  uploadConverted(item: T, output: O): Promise<void>;
  onConversionFailure(item: T, error: unknown): void;
  groups?: { items: G[]; run(group: G, resources: UploadResources): Promise<void> };
}

export class ConversionMemoryLimitError extends Error {
  constructor(public readonly size: number, public readonly limit: number) {
    super(`conversion requires ${size} bytes, exceeding the ${limit}-byte memory limit`);
    this.name = "ConversionMemoryLimitError";
  }
}

class Semaphore {
  private available: number;
  private readonly waiters: Array<() => void> = [];

  constructor(limit: number) { this.available = limit; }

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.available === 0) await new Promise<void>((resolve) => this.waiters.push(resolve));
    else this.available--;
    try { return await work(); }
    finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.available++;
    }
  }
}

class ByteGate {
  private used = 0;
  private readonly waiters: Array<{ size: number; resolve: (release: () => void) => void }> = [];

  constructor(private readonly limit: number) {}

  async reserve(size: number): Promise<() => void> {
    if (size > this.limit) throw new ConversionMemoryLimitError(size, this.limit);
    if (this.used + size > this.limit) {
      return new Promise<() => void>((resolve) => this.waiters.push({ size, resolve }));
    }
    this.used += size;
    return this.releaseFor(size);
  }

  private releaseFor(size: number) {
    return () => {
      this.used -= size;
      while (this.waiters[0] && this.used + this.waiters[0].size <= this.limit) {
        const next = this.waiters.shift()!;
        this.used += next.size;
        next.resolve(this.releaseFor(next.size));
      }
    };
  }
}

/**
 * Converted output stays owned by its conversion lane until its upload settles.
 * That gives conversion a natural backpressure boundary instead of caching a
 * whole batch of decrypted files in memory.
 */
export async function runUploadPipeline<T, O, G = never>(options: UploadPipelineOptions<T, O, G>): Promise<void> {
  const uploads = new Semaphore(options.uploadConcurrency);
  const memory = new ByteGate(options.maxConversionBytes);
  const conversions = new Semaphore(options.conversionConcurrency);
  const { groups } = options;
  const resources: UploadResources = {
    upload: work => uploads.run(work),
    convert: work => conversions.run(work),
    reserve: size => memory.reserve(size),
  };
  let failed = false;
  let failure: unknown;
  const run = async (work: () => Promise<void>) => {
    try { await work(); }
    catch (error) { if (!failed) { failed = true; failure = error; } }
  };
  await Promise.all([
    mapConcurrent(options.ready, options.uploadConcurrency, item => run(() => uploads.run(() => options.uploadReady(item))), () => failed),
    mapConcurrent(options.encrypted, options.conversionConcurrency, item => run(async () => {
      let output: O;
      let release: (() => void) | undefined;
      try {
        release = await memory.reserve(options.conversionBytes(item));
        output = await resources.convert(() => options.convert(item));
      } catch (error) {
        release?.();
        options.onConversionFailure(item, error);
        return;
      }
      try { await uploads.run(() => options.uploadConverted(item, output)); }
      finally { release(); }
    }), () => failed),
    groups && mapConcurrent(groups.items, options.uploadConcurrency, group => run(() => groups.run(group, resources)), () => failed),
  ]);
  if (failed) throw failure;
}
