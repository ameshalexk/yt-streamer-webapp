import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const webapp = fileURLToPath(new URL("..", import.meta.url));
for (const operation of ["Remove", "Clear"]) {
  test(`older HTTP save cannot undo ${operation}`, { timeout: 30000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "yt-http-delete-barrier-"));
    const socket = net.createServer();
    await new Promise((resolve) => socket.listen(0, "127.0.0.1", resolve));
    const port = socket.address().port;
    await new Promise((resolve) => socket.close(resolve));
    // Instrument a disposable copy, so the real route and store handle every request.
    const src = path.join(root, "src");
    await fs.cp(path.join(webapp, "src"), src, { recursive: true });
    await fs.writeFile(path.join(root, "package.json"), '{"type":"module"}');
    for (const dir of ["node_modules", "scripts", "public"]) {
      await fs.symlink(path.join(webapp, dir), path.join(root, dir));
    }
    const serverPath = path.join(src, "server.js");
    const source = await fs.readFile(serverPath, "utf8");
    const mutation = "const entry = await store.recordWatchHistory(payload, ticket);";
    assert.equal(source.split(mutation).length, 2, "expected one HTTP recording site");
    await fs.writeFile(serverPath, source.replace(mutation, `
      if (req.headers["x-test-hold"] === "yes") {
        await new Promise(resolve => {
          process.once("message", resolve);
          process.send({ type: "held" });
        });
      }
      ${mutation}
    `));
    const child = spawn(process.execPath, [serverPath], {
      cwd: webapp,
      env: {
        ...process.env, HOST: "127.0.0.1", PORT: String(port),
        DATA_DIR: path.join(root, "data"), LIBRARY_DIR: path.join(root, "library"),
        APNE_ICLOUD_DIR: path.join(root, "apne"),
        CATALOG_COUNTRIES_URL: "http://127.0.0.1:1/disabled",
        CATALOG_COUNTRY_PLAYLIST_BASE_URL: "http://127.0.0.1:1/disabled",
      },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-4000); });
    t.after(async () => {
      if (child.connected) child.send({ type: "release" });
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      await Promise.race([
        new Promise(resolve => child.once("exit", resolve)),
        new Promise(resolve => setTimeout(resolve, 2000)),
      ]);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await fs.rm(root, { recursive: true, force: true });
    });
    const base = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) break;
      try {
        const response = await fetch(base + "/api/watch-history", { signal: AbortSignal.timeout(500) });
        if (response.ok) { ready = true; break; }
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(ready, `isolated server did not start: ${stderr}`);
    const held = new Promise((resolve, reject) => {
      child.on("message", message => { if (message?.type === "held") resolve(); });
      child.once("exit", code => reject(new Error(`server exited ${code}: ${stderr}`)));
    });
    const history = base + "/api/watch-history";
    async function post(video, session, hold = false) {
      return fetch(history, {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-hold": hold ? "yes" : "no" },
        body: JSON.stringify({ youtubeId: video, playbackSessionId: session }),
        signal: AbortSignal.timeout(10000),
      });
    }
    const seed = await post("video-a", "old");
    assert.equal(seed.status, 201);
    const { id } = await seed.json();
    assert.ok(id);
    assert.equal((await post("video-b", "other")).status, 201);
    const old = post("video-a", "old", true);
    await held;
    const target = operation === "Remove" ? history + "/" + encodeURIComponent(id) : history;
    assert.equal((await fetch(target, { method: "DELETE" })).status, 200);
    const expected = operation === "Remove" ? ["video-b"] : [];
    const ids = rows => rows.map(row => row.youtubeId).sort();
    async function visible() {
      const response = await fetch(history);
      assert.equal(response.status, 200);
      return ids(await response.json());
    }
    assert.deepEqual(await visible(), expected);
    child.send({ type: "release" });
    const staleResponse = await old;
    assert.equal(staleResponse.status, 409);
    const disk = JSON.parse(await fs.readFile(path.join(root, "data", "store.json"), "utf8"));
    assert.deepEqual({ visible: await visible(), disk: ids(disk.watchHistory) },
      { visible: expected, disk: expected });
    const replaySession = operation === "Remove" ? "fresh" : undefined;
    const replay = await post("video-a", replaySession);
    assert.equal(replay.status, 201);
    assert.equal((await replay.json()).playbackSessionId, replaySession ?? null);
  });
}
