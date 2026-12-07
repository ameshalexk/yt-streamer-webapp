import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

async function loadOAuthModule(tag) {
  return import(`../src/lib/youtube-oauth.js?${tag}=${Date.now()}-${Math.random()}`);
}

function fakeReq() {
  return {
    protocol: "https",
    get(header) {
      if (header === "host") return "stream.example.test";
      return undefined;
    },
  };
}

function jsonRes(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

test("youtube-oauth deduplicates concurrent token refreshes and writes via unique temp files", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yt-oauth-dedupe-"));
  const tokenFile = path.join(dir, "youtube-oauth.json");
  const { config } = await import("../src/config.js");
  const origOAuth = { ...config.youtubeOAuth };
  const origFetch = globalThis.fetch;
  const origWriteFile = fs.writeFile;

  Object.assign(config.youtubeOAuth, {
    clientId: "test-client-id",
    clientSecret: "test-client-secret",
    redirectUri: "https://stream.example.test/api/youtube-auth/callback",
    tokenFile,
    maxChannels: 5,
    perChannel: 2,
    maxVideos: 10,
  });

  const createdAt = Date.now() - 3 * 60 * 60 * 1000;
  await fs.writeFile(tokenFile, JSON.stringify({
    access_token: "expired-access-token",
    refresh_token: "refresh-token-1",
    expires_at: Date.now() - 10_000,
    refresh_token_expires_in: 604799,
    created_at: createdAt,
    updated_at: createdAt,
    scope: "https://www.googleapis.com/auth/youtube.readonly",
  }), "utf8");

  const writtenPaths = [];
  let tokenCalls = 0;
  let releaseRefresh;
  const refreshGate = new Promise((resolve) => { releaseRefresh = resolve; });

  fs.writeFile = async (filePath, ...rest) => {
    writtenPaths.push(String(filePath));
    return origWriteFile(filePath, ...rest);
  };

  globalThis.fetch = async (url, init = {}) => {
    const href = String(url);
    if (href === "https://oauth2.googleapis.com/token") {
      tokenCalls += 1;
      await refreshGate;
      return jsonRes(200, {
        access_token: "fresh-access-token",
        expires_in: 3600,
        scope: "https://www.googleapis.com/auth/youtube.readonly",
      });
    }
    if (href.startsWith("https://www.googleapis.com/youtube/v3/subscriptions")) {
      assert.equal(init.headers?.Authorization, "Bearer fresh-access-token");
      return jsonRes(200, { items: [] });
    }
    throw new Error(`unexpected fetch: ${href}`);
  };

  t.after(async () => {
    globalThis.fetch = origFetch;
    fs.writeFile = origWriteFile;
    Object.assign(config.youtubeOAuth, origOAuth);
    await fs.rm(dir, { recursive: true, force: true });
  });

  const oauth = await loadOAuthModule("dedupe");
  const p1 = oauth.recommendations();
  const p2 = oauth.recommendations();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(tokenCalls, 1, "parallel requests must share one in-flight refresh_token exchange");
  releaseRefresh();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(r1.items, []);
  assert.deepEqual(r2.items, []);
  assert.equal(tokenCalls, 1);

  assert.equal(writtenPaths.length, 1);
  assert.match(writtenPaths[0], new RegExp(`youtube-oauth\\.json\\.${process.pid}\\.[0-9a-f]{12}\\.tmp$`));

  const st = await oauth.status(fakeReq());
  assert.equal(st.connected, true);
  assert.equal(st.refreshTokenExpiresAt, createdAt + 604799 * 1000,
    "refreshTokenExpiresAt must stay anchored to initial grant time across hourly access-token refreshes");
});

test("youtube-oauth cleans up unique temp file when rename fails", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yt-oauth-tmp-cleanup-"));
  const tokenFile = path.join(dir, "youtube-oauth.json");
  const { config } = await import("../src/config.js");
  const origOAuth = { ...config.youtubeOAuth };
  const origFetch = globalThis.fetch;
  const origRename = fs.rename;

  Object.assign(config.youtubeOAuth, {
    clientId: "test-client-id",
    clientSecret: "test-client-secret",
    redirectUri: "https://stream.example.test/api/youtube-auth/callback",
    tokenFile,
  });

  await fs.writeFile(tokenFile, JSON.stringify({
    access_token: "expired",
    refresh_token: "refresh-token-1",
    expires_at: Date.now() - 10_000,
  }), "utf8");

  fs.rename = async () => {
    throw new Error("simulated rename failure");
  };
  globalThis.fetch = async () => jsonRes(200, {
    access_token: "new-token",
    expires_in: 3600,
  });

  t.after(async () => {
    globalThis.fetch = origFetch;
    fs.rename = origRename;
    Object.assign(config.youtubeOAuth, origOAuth);
    await fs.rm(dir, { recursive: true, force: true });
  });

  const oauth = await loadOAuthModule("cleanup");
  await assert.rejects(oauth.recommendations(), /simulated rename failure/);
  const files = await fs.readdir(dir);
  assert.deepEqual(files, ["youtube-oauth.json"], "failed writeTokens must unlink its temp file");
});

test("youtube-oauth retries once with forced refresh on YouTube API 401 and handles invalid_grant renewal", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yt-oauth-401-retry-"));
  const tokenFile = path.join(dir, "youtube-oauth.json");
  const { config } = await import("../src/config.js");
  const origOAuth = { ...config.youtubeOAuth };
  const origFetch = globalThis.fetch;

  Object.assign(config.youtubeOAuth, {
    clientId: "test-client-id",
    clientSecret: "test-client-secret",
    redirectUri: "https://stream.example.test/api/youtube-auth/callback",
    tokenFile,
    maxChannels: 5,
    perChannel: 2,
    maxVideos: 10,
  });

  // Token appears unexpired locally, but YouTube API rejects it with 401.
  await fs.writeFile(tokenFile, JSON.stringify({
    access_token: "stale-but-unexpired-token",
    refresh_token: "refresh-token-1",
    expires_at: Date.now() + 30 * 60 * 1000,
    created_at: Date.now(),
    updated_at: Date.now(),
  }), "utf8");

  const authHeaders = [];
  let tokenRefreshes = 0;
  let nextRefreshMode = "succeed";

  globalThis.fetch = async (url, init = {}) => {
    const href = String(url);
    if (href === "https://oauth2.googleapis.com/token") {
      tokenRefreshes += 1;
      if (nextRefreshMode === "invalid_grant") {
        return jsonRes(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
      }
      return jsonRes(200, {
        access_token: "refreshed-after-401",
        expires_in: 3600,
      });
    }
    if (href.startsWith("https://www.googleapis.com/youtube/v3/subscriptions")) {
      authHeaders.push(init.headers?.Authorization);
      if (init.headers?.Authorization === "Bearer stale-but-unexpired-token") {
        return jsonRes(401, { error: { message: "Invalid Credentials" } });
      }
      if (nextRefreshMode === "invalid_grant") {
        return jsonRes(401, { error: { message: "Invalid Credentials" } });
      }
      return jsonRes(200, {
        items: [{ snippet: { title: "Chan", resourceId: { channelId: "ch1" } } }],
      });
    }
    if (href.startsWith("https://www.googleapis.com/youtube/v3/channels")) {
      authHeaders.push(init.headers?.Authorization);
      return jsonRes(200, { items: [] });
    }
    throw new Error(`unexpected fetch: ${href}`);
  };

  t.after(async () => {
    globalThis.fetch = origFetch;
    Object.assign(config.youtubeOAuth, origOAuth);
    await fs.rm(dir, { recursive: true, force: true });
  });

  const oauth = await loadOAuthModule("retry401");
  const res = await oauth.recommendations();
  assert.deepEqual(res.items, []);
  assert.equal(tokenRefreshes, 1);
  assert.deepEqual(authHeaders, [
    "Bearer stale-but-unexpired-token",
    "Bearer refreshed-after-401",
    "Bearer refreshed-after-401",
  ], "401 triggers one forced refresh and propagates the new token to subsequent API calls");

  // Now simulate revocation: 401 triggers refresh -> invalid_grant -> marks renewal_required cleanly.
  nextRefreshMode = "invalid_grant";
  await assert.rejects(oauth.recommendations(), (err) => {
    assert.equal(err.status, 401);
    assert.equal(err.renewalRequired, true);
    assert.match(err.message, /expired or was revoked/i);
    return true;
  });
  const st = await oauth.status(fakeReq());
  assert.equal(st.connected, false);
  assert.equal(st.renewalRequired, true);
});

test("youtube-oauth finishAuth stores refreshTokenExpiresAt and clears it when moving out of Testing mode", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yt-oauth-finish-"));
  const tokenFile = path.join(dir, "youtube-oauth.json");
  const { config } = await import("../src/config.js");
  const origOAuth = { ...config.youtubeOAuth };
  const origFetch = globalThis.fetch;

  Object.assign(config.youtubeOAuth, {
    clientId: "test-client-id",
    clientSecret: "test-client-secret",
    redirectUri: "https://stream.example.test/api/youtube-auth/callback",
    tokenFile,
  });

  let responsePayload = {
    access_token: "tok-testing",
    refresh_token: "ref-testing",
    expires_in: 3600,
    refresh_token_expires_in: 604799,
    scope: "https://www.googleapis.com/auth/youtube.readonly",
  };
  globalThis.fetch = async () => jsonRes(200, responsePayload);

  t.after(async () => {
    globalThis.fetch = origFetch;
    Object.assign(config.youtubeOAuth, origOAuth);
    await fs.rm(dir, { recursive: true, force: true });
  });

  const oauth = await loadOAuthModule("finish");
  const req = fakeReq();
  const state1 = new URL(oauth.authUrl(req)).searchParams.get("state");
  const before = Date.now();
  await oauth.finishAuth({ ...req, query: { code: "code-1", state: state1 } });
  const after = Date.now();
  const st1 = await oauth.status(req);
  assert.equal(st1.connected, true);
  assert.ok(st1.refreshTokenExpiresAt >= before + 604799 * 1000 && st1.refreshTokenExpiresAt <= after + 604799 * 1000);

  // Re-authorizing without refresh_token_expires_in (Production mode) clears stale Testing-mode expiry.
  responsePayload = {
    access_token: "tok-prod",
    refresh_token: "ref-prod",
    expires_in: 3600,
    scope: "https://www.googleapis.com/auth/youtube.readonly",
  };
  const state2 = new URL(oauth.authUrl(req)).searchParams.get("state");
  await oauth.finishAuth({ ...req, query: { code: "code-2", state: state2 } });
  const st2 = await oauth.status(req);
  assert.equal(st2.connected, true);
  assert.equal(st2.refreshTokenExpiresAt, null);
});
