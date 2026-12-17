// Bu test scripti, splat optimization akisinin basari ve hata kosullarini otomatik olarak dogrular.

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createSplatOptimizer } from "./splatOptimization.mjs";

const tempDir = await mkdtemp(path.join(os.tmpdir(), "splat-optimization-check-"));

try {
  const inputPath = path.join(tempDir, "scene.ply");
  const cliPath = path.join(tempDir, "fake-converter.mjs");
  const input = Buffer.alloc(100, 7);
  await writeFile(inputPath, input);
  await writeFile(cliPath, "// Test converter placeholder.\n");

  const optimizer = createSplatOptimizer({
    rootDir: tempDir,
    cliPath,
    timeoutMs: 5000,
    runProcess: async (_command, args) => writeFile(args.at(-1), Buffer.alloc(10, 3)),
    logger: { error() {} }
  });
  const original = {
    fileName: "scene.ply",
    filePath: inputPath,
    source: "/downloads/splats/test/scene.ply",
    sizeBytes: input.length
  };
  const optimized = await optimizer.optimize(original);

  assert.equal(optimizer.enabled, true);
  assert.equal(optimized.optimization.status, "optimized");
  assert.equal(optimized.optimization.format, "sog");
  assert.equal(optimized.optimization.savedBytes, 90);
  assert.equal(optimized.optimization.ratio, 0.1);
  assert.equal(optimized.upload.fileName, "scene.sog");
  assert.equal(optimized.upload.source, "/downloads/splats/test/scene.sog");
  assert.equal((await readFile(optimized.upload.filePath)).length, 10);
  assert.deepEqual(await readFile(inputPath), input);

  const nativeSog = await optimizer.optimize({
    ...original,
    fileName: "scene.sog",
    filePath: path.join(tempDir, "scene.sog"),
    source: "/downloads/splats/test/scene.sog"
  });
  assert.equal(nativeSog.optimization.status, "native");

  const missing = createSplatOptimizer({
    rootDir: tempDir,
    cliPath: path.join(tempDir, "missing.mjs"),
    logger: { error() {} }
  });
  const fallback = await missing.optimize(original);
  assert.equal(fallback.optimization.status, "fallback");
  assert.equal(fallback.optimization.reason, "optimizer_unavailable");
  assert.equal(fallback.upload.filePath, inputPath);

  console.log("Splat optimization checks passed.");
} finally {
  await rm(tempDir, { recursive: true, force: true });
}
