// Bu test scripti, linux release manager akisinin basari ve hata kosullarini otomatik olarak dogrular.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ReleaseActivationError,
  activateLinuxRelease,
  createLinuxOperations,
  parseLinuxReleaseArguments,
  rollbackLinuxRelease,
  waitForLocalReadiness
} from "../deployment/linux-release-manager.mjs";
import {
  buildRelease,
  verifyRelease
} from "../deployment/release-builder.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporaryDir = await mkdtemp(path.join(os.tmpdir(), "splat-linux-release-"));
const trustedHash = "a".repeat(64);

try {
  await checkInstalledReleaseVerification();
  await checkSuccessfulActivation();
  await checkAutomaticRollback();
  await checkFirstInstallRecovery();
  await checkRollbackCommand();
  await checkArgumentsAndReadiness();
  console.log(
    "Linux release manager checks passed: installed manifest, atomic activation, readiness and rollback."
  );
} finally {
  await rm(temporaryDir, { recursive: true, force: true });
}

async function checkInstalledReleaseVerification() {
  const built = await buildRelease({
    rootDir,
    outputDir: path.join(temporaryDir, "releases"),
    releaseId: "linux-installed-check"
  });
  const linkedRelease = path.join(temporaryDir, "linked-release");
  await symlink(
    built.releaseDir,
    linkedRelease,
    process.platform === "win32" ? "junction" : "dir"
  );
  await assert.rejects(
    verifyRelease({ releaseDir: linkedRelease }),
    /Release koku normal bir dizin/
  );
  await rm(linkedRelease, { force: true });
  await mkdir(path.join(built.releaseDir, "node_modules", "example"), { recursive: true });
  await mkdir(path.join(built.releaseDir, "data"), { recursive: true });
  await mkdir(path.join(built.releaseDir, "storage"), { recursive: true });
  await mkdir(path.join(built.releaseDir, "downloads", "logos"), { recursive: true });
  await mkdir(path.join(built.releaseDir, "downloads", "splats"), { recursive: true });
  await writeFile(
    path.join(built.releaseDir, "node_modules", "example", "index.js"),
    "export default true;\n",
    "utf8"
  );

  await assert.rejects(
    verifyRelease({
      releaseDir: built.releaseDir,
      expectedManifestSha256: built.manifestSha256
    }),
    /dosya envanteri eslesmiyor/
  );
  const installed = await verifyRelease({
    releaseDir: built.releaseDir,
    expectedManifestSha256: built.manifestSha256,
    allowDeploymentArtifacts: true
  });
  assert.equal(installed.ok, true);

  const listedFile = path.join(built.releaseDir, "app", "src", "api.js");
  const original = await readFile(listedFile);
  original[Math.min(8, original.length - 1)] ^= 1;
  await writeFile(listedFile, original);
  await assert.rejects(
    verifyRelease({
      releaseDir: built.releaseDir,
      expectedManifestSha256: built.manifestSha256,
      allowDeploymentArtifacts: true
    }),
    /SHA-256 eslesmiyor/
  );
}

async function checkSuccessfulActivation() {
  const releaseDir = "/opt/splat-viewer/releases/release-new";
  const fake = createFakeOperations({
    previous: {
      releaseDir: "/opt/splat-viewer/releases/release-old",
      releaseId: "release-old"
    }
  });
  const result = await activateLinuxRelease({
    releaseDir,
    expectedManifestSha256: trustedHash,
    operations: fake.operations
  });

  assert.deepEqual(result, {
    ok: true,
    command: "activate",
    releaseId: "release-new",
    previousReleaseId: "release-old",
    manifestSha256: trustedHash,
    fileCount: 42,
    totalBytes: 2048
  });
  assert.deepEqual(fake.calls, [
    "host",
    "candidate:release-new",
    "verify:clean:release-new",
    "location:release-new",
    "current",
    "prepare:release-new",
    "verify:installed:release-new",
    "switch:release-new",
    "restart",
    "ready"
  ]);
}

async function checkAutomaticRollback() {
  const fake = createFakeOperations({
    previous: {
      releaseDir: "/opt/splat-viewer/releases/release-stable",
      releaseId: "release-stable"
    },
    readinessFailures: 1
  });
  let captured;
  try {
    await activateLinuxRelease({
      releaseDir: "/opt/splat-viewer/releases/release-broken",
      expectedManifestSha256: trustedHash,
      operations: fake.operations
    });
  } catch (error) {
    captured = error;
  }

  assert.ok(captured instanceof ReleaseActivationError);
  assert.equal(captured.rollbackSucceeded, true);
  assert.deepEqual(fake.calls.slice(-5), [
    "restart",
    "ready",
    "switch:release-stable",
    "restart",
    "ready"
  ]);
  assert.equal(fake.calls.includes("switch:release-broken"), true);
}

async function checkFirstInstallRecovery() {
  const fake = createFakeOperations({ previous: null, readinessFailures: 1 });
  let captured;
  try {
    await activateLinuxRelease({
      releaseDir: "/opt/splat-viewer/releases/release-first",
      expectedManifestSha256: trustedHash,
      operations: fake.operations
    });
  } catch (error) {
    captured = error;
  }

  assert.ok(captured instanceof ReleaseActivationError);
  assert.equal(captured.rollbackSucceeded, true);
  assert.deepEqual(fake.calls.slice(-4), ["restart", "ready", "remove-current", "stop"]);
}

async function checkRollbackCommand() {
  const fake = createFakeOperations({
    previous: {
      releaseDir: "/opt/splat-viewer/releases/release-current",
      releaseId: "release-current"
    }
  });
  const result = await rollbackLinuxRelease({
    releaseDir: "/opt/splat-viewer/releases/release-previous",
    expectedManifestSha256: trustedHash,
    operations: fake.operations
  });

  assert.equal(result.command, "rollback");
  assert.equal(result.releaseId, "release-previous");
  assert.equal(fake.calls.includes("prepare:release-previous"), false);
  assert.equal(fake.calls.includes("prepared:release-previous"), true);
  assert.equal(fake.calls.filter((item) => item.startsWith("verify:")).length, 1);
}

async function checkArgumentsAndReadiness() {
  assert.deepEqual(
    parseLinuxReleaseArguments([
      "activate",
      "--release",
      "/opt/splat-viewer/releases/release-new",
      "--manifest-sha256",
      trustedHash,
      "--timeout-ms",
      "60000"
    ]),
    {
      command: "activate",
      releaseDir: "/opt/splat-viewer/releases/release-new",
      expectedManifestSha256: trustedHash,
      timeoutMs: 60_000
    }
  );
  assert.throws(
    () => parseLinuxReleaseArguments(["activate", "--release", "/tmp/release"]),
    /zorunludur/
  );
  assert.throws(
    () => createLinuxOperations({ readinessUrl: "https://example.com/api/ready" }),
    /yalnizca yerel/
  );

  let requests = 0;
  const readiness = await waitForLocalReadiness({
    timeoutMs: 5_000,
    pollMs: 1,
    fetchImpl: async () => {
      requests += 1;
      return new Response(
        JSON.stringify(
          requests === 1
            ? { ok: false, dataBackend: "file" }
            : { ok: true, dataBackend: "postgres" }
        ),
        {
          status: requests === 1 ? 503 : 200,
          headers: { "content-type": "application/json" }
        }
      );
    }
  });
  assert.equal(readiness.ok, true);
  assert.equal(requests, 2);
}

function createFakeOperations({ previous, readinessFailures = 0 }) {
  const calls = [];
  let readyCalls = 0;
  const verification = (releaseDir) => ({
    ok: true,
    releaseDir,
    releaseId: path.posix.basename(releaseDir),
    manifestSha256: trustedHash,
    fileCount: 42,
    totalBytes: 2048
  });
  return {
    calls,
    operations: {
      assertHost: async () => calls.push("host"),
      assertCandidate: async (releaseDir) =>
        calls.push(`candidate:${path.posix.basename(releaseDir)}`),
      verify: async (releaseDir, _hash, installed) => {
        calls.push(`verify:${installed ? "installed" : "clean"}:${path.posix.basename(releaseDir)}`);
        return verification(releaseDir);
      },
      assertLocation: async (_releaseDir, releaseId) =>
        calls.push(`location:${releaseId}`),
      current: async () => {
        calls.push("current");
        return previous;
      },
      prepare: async ({ releaseId }) => calls.push(`prepare:${releaseId}`),
      assertPrepared: async ({ releaseId }) => calls.push(`prepared:${releaseId}`),
      switchTo: async (releaseDir) =>
        calls.push(`switch:${path.posix.basename(releaseDir)}`),
      removeCurrent: async () => calls.push("remove-current"),
      restart: async () => calls.push("restart"),
      stop: async () => calls.push("stop"),
      ready: async () => {
        calls.push("ready");
        readyCalls += 1;
        if (readyCalls <= readinessFailures) throw new Error("readiness_failed");
      }
    }
  };
}
