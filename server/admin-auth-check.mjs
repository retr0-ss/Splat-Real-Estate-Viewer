// Bu test scripti, admin auth akisinin basari ve hata kosullarini otomatik olarak dogrular.

import assert from "node:assert/strict";
import { mkdtemp, rm, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  adminSessionCookie,
  clearAdminSessionCookies,
  createAdminAuthManager,
  createAdminPasswordRecord,
  loadAdminAuthManager,
  readAdminPasswordRecord,
  verifyAdminPassword,
  writeAdminPasswordRecord
} from "../server/adminAuth.mjs";

const temporaryDir = await mkdtemp(path.join(os.tmpdir(), "splat-admin-auth-"));
const credentialsFile = path.join(temporaryDir, "admin-auth.json");
const initialPassword = "Dogru-Sifre-2026!";
const replacementPassword = "Yeni-Sifre-2026!";

try {
  await assert.rejects(() => createAdminPasswordRecord("kisa"), /12-256/);
  await writeAdminPasswordRecord(credentialsFile, initialPassword, 1_750_000_000_000);
  const record = await readAdminPasswordRecord(credentialsFile);
  assert.equal(await verifyAdminPassword(initialPassword, record), true);
  assert.equal(await verifyAdminPassword("Yanlis-Sifre-2026!", record), false);
  assert.notEqual(record.passwordHash, initialPassword);

  let clock = 10_000;
  const manager = createAdminAuthManager({
    passwordRecord: record,
    now: () => clock,
    sessionTtlMs: 20_000,
    idleTtlMs: 5_000,
    loginWindowMs: 10_000,
    loginBlockMs: 30_000,
    maxLoginFailures: 3
  });

  assert.equal((await manager.login("yanlis-sifre-1", "10.0.0.1")).status, 401);
  assert.equal((await manager.login("yanlis-sifre-2", "10.0.0.1")).status, 401);
  const blocked = await manager.login("yanlis-sifre-3", "10.0.0.1");
  assert.equal(blocked.status, 429);
  assert.equal((await manager.login(initialPassword, "10.0.0.1")).status, 429);

  const login = await manager.login(initialPassword, "10.0.0.2");
  assert.equal(login.ok, true);
  const localCookie = adminSessionCookie(login.token);
  assert.match(localCookie, /^splat_admin_session=/);
  assert.match(localCookie, /HttpOnly/);
  assert.match(localCookie, /SameSite=Strict/);
  assert.doesNotMatch(localCookie, /; Secure/);

  const session = await manager.authenticate(localCookie.split(";", 1)[0]);
  assert.equal(manager.verifyCsrf(session, login.csrfToken), true);
  assert.equal(manager.verifyCsrf(session, "yanlis-csrf"), false);

  const secureCookie = adminSessionCookie(login.token, { secure: true });
  assert.match(secureCookie, /^__Host-splat_admin_session=/);
  assert.match(secureCookie, /; Secure/);
  assert.equal(clearAdminSessionCookies().length, 2);

  clock += 5_001;
  assert.equal(await manager.authenticate(localCookie.split(";", 1)[0]), null);

  const reloadManager = await loadAdminAuthManager({ credentialsFile });
  const oldLogin = await reloadManager.login(initialPassword, "10.0.0.3");
  assert.equal(oldLogin.ok, true);
  const oldCookie = adminSessionCookie(oldLogin.token).split(";", 1)[0];

  await writeAdminPasswordRecord(credentialsFile, replacementPassword, 1_760_000_000_000);
  const future = new Date(Date.now() + 2_000);
  await utimes(credentialsFile, future, future);

  assert.equal(await reloadManager.authenticate(oldCookie), null);
  assert.equal((await reloadManager.login(initialPassword, "10.0.0.3")).status, 401);
  assert.equal((await reloadManager.login(replacementPassword, "10.0.0.4")).ok, true);

  console.log("Admin auth checks passed.");
} finally {
  await rm(temporaryDir, { recursive: true, force: true });
}