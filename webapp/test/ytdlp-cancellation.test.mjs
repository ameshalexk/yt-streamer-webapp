import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

test("search and latest channel yt-dlp subprocesses stop when their signal aborts", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yt-dlp-cancel-"));
  const executable = path.join(dir, "yt-dlp");
  await fs.writeFile(executable, "#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n");
  await fs.chmod(executable, 0o755);
  const prior = process.env.YTDLP_PATH;
  process.env.YTDLP_PATH = executable;
  try {
    const moduleUrl = pathToFileURL(path.resolve("src/lib/ytdlp.js"));
    moduleUrl.searchParams.set("cancel-test", String(Date.now()));
    const { searchVideos, latestChannelVideos } = await import(moduleUrl.href);
    for (const operation of [
      (signal) => searchVideos("cancel me", { signal }),
      (signal) => latestChannelVideos("mkbhd", { signal }),
    ]) {
      const controller = new AbortController();
      const pending = operation(controller.signal);
      setTimeout(() => controller.abort(), 40);
      await assert.rejects(pending, (error) => error.name === "AbortError" && error.code === "ABORT_ERR");
    }
  } finally {
    if (prior === undefined) delete process.env.YTDLP_PATH;
    else process.env.YTDLP_PATH = prior;
    await fs.rm(dir, { recursive: true, force: true });
  }
});
