// Bu test scripti, windows background task akisinin basari ve hata kosullarini otomatik olarak dogrular.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const launcher = await read("server/background-task-launcher.vbs");
const viewerTask = await read("server/viewer-startup-task.ps1");
const backupTask = await read("server/postgres-backup-task.ps1");

for (const required of [
  'Case "viewer"',
  'Case "watchdog"',
  'Case "backup"',
  '"viewer-startup.ps1"',
  '"viewer-watchdog.ps1"',
  '"postgres-maintenance.ps1"',
  "shell.Run(command, 0, True)"
]) {
  assert.match(launcher, new RegExp(escapeRegExp(required)));
}
assert.match(launcher, /WScript\.Arguments\.Count <> 1/);
assert.doesNotMatch(launcher, /WScript\.Arguments\.Item\([1-9]/);
assert.doesNotMatch(launcher, /\b(?:Eval|Execute|ShellExecute)\b/i);
assert.doesNotMatch(launcher, /cmd\.exe/i);

for (const taskScript of [viewerTask, backupTask]) {
  assert.match(taskScript, /background-task-launcher\.vbs/);
  assert.match(taskScript, /System32\\wscript\.exe/);
  assert.match(taskScript, /\/\/B \/\/Nologo/);
  assert.match(taskScript, /New-ScheduledTaskAction -Execute \$wscript/);
  assert.doesNotMatch(
    taskScript,
    /New-ScheduledTaskAction -Execute \$powershell/
  );
}

assert.match(viewerTask, /backgroundLauncher.*viewer"/);
assert.match(viewerTask, /backgroundLauncher.*watchdog"/);
assert.match(viewerTask, /-LogonType Interactive -RunLevel Limited/);
assert.match(backupTask, /backgroundLauncher.*backup"/);
assert.match(backupTask, /-LogonType Interactive -RunLevel Limited/);

console.log(
  "Windows background task checks passed: allowlisted launcher, hidden execution and limited interactive principal."
);

async function read(relativePath) {
  return readFile(path.join(rootDir, relativePath), "utf8");
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
