// Bu test scripti, handoff builder akisinin basari ve hata kosullarini otomatik olarak dogrular.

import assert from "node:assert/strict";

import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildHandoff,
  handoffOperatorFiles,
  parseHandoffArguments,
  validateArchiveEntries,
  verifyHandoffArchive,
  verifyHandoffDirectory
} from "../deployment/handoff-builder.mjs";
import { buildRelease } from "../deployment/release-builder.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporaryDir = await mkdtemp(path.join(os.tmpdir(), "splat-handoff-check-"));

try {
  await checkBuildAndVerification();
  checkArchiveEntryPolicy();
  checkArguments();
  console.log(
    "Production handoff checks passed: nested manifests, archive hash, inventory and traversal policy."
  );
} finally {
  await rm(temporaryDir, { recursive: true, force: true });
}

async function checkBuildAndVerification() {
  const archiveOperations = createFakeArchiveOperations();
  const release = await buildRelease({
    rootDir,
    outputDir: path.join(temporaryDir, "releases"),
    releaseId: "v0.1.0-handoff-test",
    now: new Date("2026-07-29T18:30:00.000Z")
  });
  const handoff = await buildHandoff({
    releaseDir: release.releaseDir,
    expectedReleaseManifestSha256: release.manifestSha256,
    rootDir,
    outputDir: path.join(temporaryDir, "handoffs"),
    handoffId: "v0.1.0-handoff-test-package",
    now: new Date("2026-07-29T18:31:00.000Z"),
    archiveOperations
  });

  assert.equal(handoff.ok, true);
  assert.equal(handoff.releaseId, release.releaseId);
  assert.equal(handoff.releaseManifestSha256, release.manifestSha256);
  assert.match(handoff.archiveSha256, /^[a-f0-9]{64}$/);
  assert.match(handoff.manifestSha256, /^[a-f0-9]{64}$/);
  assert.equal(handoff.fileCount > release.fileCount, true);
  assert.equal(handoff.totalBytes > release.totalBytes, true);

  const verified = await verifyHandoffDirectory({
    bundleDir: handoff.bundleDir,
    expectedManifestSha256: handoff.manifestSha256,
    expectedReleaseManifestSha256: release.manifestSha256
  });
  assert.equal(verified.ok, true);
  assert.equal(verified.releaseId, release.releaseId);

  const archive = await verifyHandoffArchive({
    archivePath: handoff.archivePath,
    expectedArchiveSha256: handoff.archiveSha256,
    archiveOperations
  });
  assert.equal(archive.ok, true);
  assert.equal(archive.handoffId, handoff.handoffId);
  assert.equal(archive.fileCount, handoff.fileCount + 1);

  await assert.rejects(
    verifyHandoffArchive({
      archivePath: handoff.archivePath,
      expectedArchiveSha256: "0".repeat(64),
      archiveOperations
    }),
    /archive SHA-256/
  );
  await assert.rejects(
    verifyHandoffDirectory({
      bundleDir: handoff.bundleDir,
      expectedManifestSha256: "0".repeat(64),
      expectedReleaseManifestSha256: release.manifestSha256
    }),
    /manifest SHA-256/
  );

  const manifest = JSON.parse(
    await readFile(path.join(handoff.bundleDir, "handoff-manifest.json"), "utf8")
  );
  assert.deepEqual(manifest.operator.files, handoffOperatorFiles);
  assert.deepEqual(
    manifest.operator.entrypoints,
    {
      bootstrap: "deployment/linux-host-bootstrap.mjs",
      readiness: "deployment/linux-host-readiness.mjs",
      releaseManager: "deployment/linux-release-manager.mjs",
      verifier: "deployment/handoff-builder.mjs"
    }
  );
  for (const forbidden of [
    /(?:^|\/)data\//,
    /deployment-backups\//,
    /downloads\/logos\//,
    /downloads\/splats\//,
    /node_modules\//,
    /(?:^|\/)(?:production|caddy)\.env$/i,
    /\.dpapi\.json$/i,
    /storage\//
  ]) {
    assert.equal(
      manifest.files.some((file) => forbidden.test(file.path)),
      false,
      `Handoff hassas yol iceriyor: ${forbidden}`
    );
  }

  const extractionRoot = path.join(temporaryDir, "extracted");
  const extractedBundle = path.join(extractionRoot, handoff.handoffId);
  await mkdir(extractionRoot);
  await cp(handoff.bundleDir, extractedBundle, {
    recursive: true,
    errorOnExist: true
  });
  const extracted = await verifyHandoffDirectory({
    bundleDir: extractedBundle,
    expectedManifestSha256: handoff.manifestSha256,
    expectedReleaseManifestSha256: release.manifestSha256
  });
  assert.equal(extracted.ok, true);

  const tampered = path.join(extractedBundle, "operator", "README.md");
  const original = await readFile(tampered);
  original[Math.min(20, original.length - 1)] ^= 1;
  await writeFile(tampered, original);
  await assert.rejects(
    verifyHandoffDirectory({
      bundleDir: extractedBundle,
      expectedManifestSha256: handoff.manifestSha256,
      expectedReleaseManifestSha256: release.manifestSha256
    }),
    /SHA-256 eslesmiyor/
  );

  const cleanExtractionRoot = path.join(temporaryDir, "extracted-extra");
  const cleanBundle = path.join(cleanExtractionRoot, handoff.handoffId);
  await mkdir(cleanExtractionRoot);
  await cp(handoff.bundleDir, cleanBundle, {
    recursive: true,
    errorOnExist: true
  });
  await writeFile(path.join(cleanBundle, "unlisted.txt"), "unexpected", "utf8");
  await assert.rejects(
    verifyHandoffDirectory({
      bundleDir: cleanBundle,
      expectedManifestSha256: handoff.manifestSha256,
      expectedReleaseManifestSha256: release.manifestSha256
    }),
    /dosya envanteri eslesmiyor/
  );
}

function checkArchiveEntryPolicy() {
  const handoffId = "safe-handoff";
  const valid = [
    { name: `${handoffId}/`, type: "d" },
    { name: `${handoffId}/handoff-manifest.json`, type: "-" },
    { name: `${handoffId}/operator/package.json`, type: "-" },
    { name: `${handoffId}/release/release-id/package.json`, type: "-" }
  ];
  assert.equal(validateArchiveEntries(valid, { expectedHandoffId: handoffId }), true);
  assert.throws(
    () =>
      validateArchiveEntries(
        [...valid, { name: `${handoffId}/../escape`, type: "-" }],
        { expectedHandoffId: handoffId }
      ),
    /koku disina/
  );
  assert.throws(
    () =>
      validateArchiveEntries(
        [...valid, { name: `${handoffId}/operator/link`, type: "l" }],
        { expectedHandoffId: handoffId }
      ),
    /link veya ozel/
  );
  assert.throws(
    () =>
      validateArchiveEntries(
        [...valid, { name: `${handoffId}\\operator\\bad`, type: "-" }],
        { expectedHandoffId: handoffId }
      ),
    /Guvenli olmayan/
  );
  assert.throws(
    () => validateArchiveEntries([...valid, valid[1]], { expectedHandoffId: handoffId }),
    /yinelenen/
  );
  assert.throws(
    () =>
      validateArchiveEntries(
        valid,
        {
          expectedHandoffId: handoffId,
          expectedFilePaths: [
            "handoff-manifest.json",
            "operator/package.json",
            "release/release-id/other.json"
          ]
        }
      ),
    /envanteri/
  );
}

function checkArguments() {
  assert.deepEqual(
    parseHandoffArguments([
      "build",
      "--release",
      "./release",
      "--release-manifest-sha256",
      "a".repeat(64)
    ]).command,
    "build"
  );
  assert.deepEqual(
    parseHandoffArguments([
      "verify",
      "--bundle",
      "./bundle",
      "--manifest-sha256",
      "b".repeat(64),
      "--release-manifest-sha256",
      "a".repeat(64)
    ]).command,
    "verify"
  );
  assert.deepEqual(
    parseHandoffArguments([
      "verify-archive",
      "--archive",
      "./bundle.tar.gz",
      "--archive-sha256",
      "c".repeat(64)
    ]).command,
    "verify-archive"
  );
  assert.throws(() => parseHandoffArguments(["build"]), /Kullanim/);
  assert.throws(
    () =>
      parseHandoffArguments([
        "build",
        "--release",
        "./one",
        "--release",
        "./two",
        "--release-manifest-sha256",
        "a".repeat(64)
      ]),
    /argumanlari/
  );
  assert.throws(() => parseHandoffArguments(["unknown"]), /build, verify/);
}

function createFakeArchiveOperations() {
  return {
    async create({ archivePath, sourceParent, sourceName }) {
      const entries = [];
      await collectFakeArchiveEntries(
        path.join(sourceParent, sourceName),
        `${sourceName}/`,
        entries
      );
      await writeFile(archivePath, JSON.stringify({ entries }), "utf8");
    },
    async list(archivePath) {
      const payload = JSON.parse(await readFile(archivePath, "utf8"));
      return payload.entries;
    }
  };
}

async function collectFakeArchiveEntries(absolutePath, archivePath, entries) {
  entries.push({ name: archivePath, type: "d" });
  const children = await readdir(absolutePath, { withFileTypes: true });
  children.sort((left, right) => left.name.localeCompare(right.name, "en"));

  for (const child of children) {
    const childAbsolutePath = path.join(absolutePath, child.name);
    const childArchivePath = `${archivePath}${child.name}`;
    if (child.isDirectory()) {
      await collectFakeArchiveEntries(
        childAbsolutePath,
        `${childArchivePath}/`,
        entries
      );
      continue;
    }
    if (!child.isFile()) {
      throw new Error(`Test arsivinde desteklenmeyen girdi: ${childArchivePath}`);
    }
    entries.push({ name: childArchivePath, type: "-" });
  }
}
