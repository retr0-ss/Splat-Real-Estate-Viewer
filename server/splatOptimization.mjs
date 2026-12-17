// Yuklenen PLY dosyalarini kuyrukta SOG formatina cevirir ve hata halinde kaynagi korur.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { stat, unlink } from "node:fs/promises";
import path from "node:path";

const toolName = "@playcanvas/splat-transform";
const toolVersion = "2.7.1";

export function createSplatOptimizer(options = {}) {
  const rootDir = path.resolve(options.rootDir || process.cwd());
  const cliPath = path.resolve(
    options.cliPath || path.join(rootDir, "node_modules", toolName, "bin", "cli.mjs")
  );
  const timeoutMs = positiveInteger(options.timeoutMs, 10 * 60 * 1000);
  const maxWorkers = clampInteger(options.maxWorkers, 1, 8, 4);
  const requestedGpu = cleanGpuOption(options.gpu);
  const enabled = options.enabled !== false && existsSync(cliPath);
  const logger = options.logger || console;
  const execute = options.runProcess || runProcess;
  let queue = Promise.resolve();

  async function optimize(upload) {
    const extension = path.extname(upload?.filePath || "").toLowerCase();
    if (extension !== ".ply") {
      return {
        upload,
        optimization: {
          status: extension === ".sog" ? "native" : "skipped",
          format: extension.replace(".", "") || "unknown"
        }
      };
    }

    if (!enabled) {
      return {
        upload,
        optimization: { status: "fallback", format: "ply", reason: "optimizer_unavailable" }
      };
    }

    const task = queue.then(() => convertPly(upload), () => convertPly(upload));
    queue = task.catch(() => undefined);
    return task;
  }

  async function convertPly(upload) {
    const startedAt = Date.now();
    const outputPath = replaceExtension(upload.filePath, ".sog");
    const outputSource = replaceExtension(upload.source, ".sog");
    const outputFileName = replaceExtension(upload.fileName, ".sog");
    let lastError = null;

    for (const gpu of gpuAttempts(requestedGpu)) {
      await unlink(outputPath).catch(() => undefined);
      const args = [
        cliPath,
        "--no-tty",
        "--quiet",
        "--max-workers",
        String(maxWorkers)
      ];
      if (gpu) args.push("--gpu", gpu);
      args.push(upload.filePath, outputPath);

      try {
        await execute(process.execPath, args, { cwd: rootDir, timeoutMs });
        const output = await stat(outputPath);
        if (!output.isFile() || output.size < 1) throw new Error("optimizer_empty_output");

        const ratio = output.size / Math.max(1, upload.sizeBytes);
        return {
          upload: {
            ...upload,
            fileName: outputFileName,
            filePath: outputPath,
            source: outputSource,
            sizeBytes: output.size
          },
          optimization: {
            status: "optimized",
            format: "sog",
            sourceFormat: "ply",
            tool: toolName,
            toolVersion,
            sourceBytes: upload.sizeBytes,
            outputBytes: output.size,
            savedBytes: Math.max(0, upload.sizeBytes - output.size),
            ratio: roundRatio(ratio),
            reductionPercent: roundNumber((1 - ratio) * 100, 1),
            durationMs: Date.now() - startedAt,
            workers: maxWorkers,
            device: gpu || "auto"
          }
        };
      } catch (error) {
        lastError = error;
      }
    }

    await unlink(outputPath).catch(() => undefined);
    logger.error?.(`Splat optimizasyonu tamamlanamadi: ${lastError?.message || "unknown"}`);
    return {
      upload,
      optimization: {
        status: "fallback",
        format: "ply",
        reason: "conversion_failed",
        durationMs: Date.now() - startedAt
      }
    };
  }

  return {
    enabled,
    optimize,
    tool: { name: toolName, version: toolVersion }
  };
}

function runProcess(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"]
    });
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      child.kill();
      finish(new Error("optimizer_timeout"));
    }, options.timeoutMs);

    child.stderr.on("data", (chunk) => {
      if (stderr.length < 32_000) stderr += chunk.toString();
    });
    child.once("error", finish);
    child.once("exit", (code, signal) => {
      if (code === 0) finish();
      else finish(new Error(cleanProcessError(stderr, code, signal)));
    });

    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    }
  });
}

function gpuAttempts(value) {
  if (value === "cpu") return ["cpu"];
  if (/^\d+$/.test(value)) return [value, "cpu"];
  return ["", "cpu"];
}

function replaceExtension(value, extension) {
  return String(value || "").replace(/\.[^.\\/]+$/i, extension);
}

function cleanGpuOption(value) {
  const gpu = String(value ?? "").trim().toLowerCase();
  return /^(auto|cpu|\d+)$/.test(gpu) ? (gpu === "auto" ? "" : gpu) : "";
}

function cleanProcessError(stderr, code, signal) {
  const detail = String(stderr || "").replace(/\s+/g, " ").trim().slice(0, 500);
  return detail || `optimizer_exit_${code ?? signal ?? "unknown"}`;
}

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function clampInteger(value, min, max, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, Math.floor(parsed))) : fallback;
}

function roundRatio(value) {
  return roundNumber(value, 4);
}

function roundNumber(value, decimals) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}