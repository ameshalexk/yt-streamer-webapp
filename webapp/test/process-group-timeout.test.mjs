import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

const wrapper = new URL("../scripts/run-process-group-timeout.mjs", import.meta.url);

test("browser watchdog stops descendants that ignore TERM", { timeout: 8_000 }, async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "yt-streamer-watchdog-"));
  const fixture = path.join(directory, "hung-fixture.mjs");
  const childPidFile = path.join(directory, "child.pid");
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(fixture, `
    import { spawn } from "node:child_process";
    import { writeFile } from "node:fs/promises";
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
    await writeFile(${JSON.stringify(childPidFile)}, String(child.pid));
    setInterval(() => {}, 1000);
  `);

  try {
    const result = execFileSync(process.execPath, [wrapper.pathname, "1200", fixture], {
      encoding: "utf8",
      timeout: 6_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    assert.fail(`watchdog unexpectedly succeeded: ${result}`);
  } catch (error) {
    assert.equal(error.status, 124, error.stderr?.toString());
    assert.match(error.stderr.toString(), /process group was stopped/);
  }

  const childPid = Number(await readFile(childPidFile, "utf8"));
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      process.kill(childPid, 0);
      const state = spawnSync("ps", ["-o", "stat=", "-p", String(childPid)], { encoding: "utf8" });
      if (state.status === 0 && state.stdout.trim().startsWith("Z")) return;
      await delay(50);
    } catch (error) {
      if (error.code === "ESRCH") return;
      throw error;
    }
  }
  assert.fail(`watchdog left child process ${childPid} running`);
});
