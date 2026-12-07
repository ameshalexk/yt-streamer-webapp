import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { config } from "../config.js";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const API_BASE = "https://www.googleapis.com/youtube/v3";
const SCOPES = ["https://www.googleapis.com/auth/youtube.readonly"];
const VIDEO_CATEGORIES = new Map(Object.entries({
  1: "Film & Animation",
  2: "Autos & Vehicles",
  10: "Music",
  15: "Pets & Animals",
  17: "Sports",
  19: "Travel & Events",
  20: "Gaming",
  22: "People & Blogs",
  23: "Comedy",
  24: "Entertainment",
  25: "News & Politics",
  26: "Howto & Style",
  27: "Education",
  28: "Science & Technology",
  29: "Nonprofits & Activism",
}));

const pendingStates = new Map();
let refreshPromise = null;
let authGeneration = 0;

function isConfigured() {
  return Boolean(config.youtubeOAuth.clientId && config.youtubeOAuth.clientSecret);
}

function requestBaseUrl(req) {
  if (config.youtubeOAuth.redirectUri) {
    const u = new URL(config.youtubeOAuth.redirectUri);
    return `${u.protocol}//${u.host}`;
  }
  const proto = req.get("x-forwarded-proto") || req.protocol || "http";
  const host = req.get("x-forwarded-host") || req.get("host");
  return `${proto}://${host}`;
}

function redirectUri(req) {
  return config.youtubeOAuth.redirectUri || `${requestBaseUrl(req)}/api/youtube-auth/callback`;
}

async function readTokens() {
  try {
    return JSON.parse(await fs.readFile(config.youtubeOAuth.tokenFile, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

function computeRefreshTokenExpiresAt(tokens) {
  if (!tokens) return null;
  const explicit = Number(tokens.refresh_token_expires_at);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const expiresIn = Number(tokens.refresh_token_expires_in);
  if (!Number.isFinite(expiresIn) || expiresIn <= 0) return null;
  const base = Number(tokens.created_at || tokens.updated_at || 0);
  if (!Number.isFinite(base) || base <= 0) return null;
  return base + (expiresIn * 1000);
}

async function writeTokens(tokens) {
  await fs.mkdir(path.dirname(config.youtubeOAuth.tokenFile), { recursive: true });
  const tmp = `${config.youtubeOAuth.tokenFile}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    await fs.writeFile(tmp, JSON.stringify(tokens, null, 2), { encoding: "utf8", mode: 0o600, flag: "wx" });
    await fs.rename(tmp, config.youtubeOAuth.tokenFile);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
}

async function deleteTokens() {
  try {
    await fs.unlink(config.youtubeOAuth.tokenFile);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
}

async function tokenRequest(body) {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error_description || data.error || `Google token request failed (${res.status})`);
    err.status = res.status === 400 && data.error === "invalid_grant" ? 401 : res.status;
    err.oauthCode = data.error || null;
    throw err;
  }
  return data;
}

function renewalError(message = "YouTube authorization expired or was revoked") {
  const err = new Error(`${message}. Tap Renew to reconnect YouTube.`);
  err.status = 401;
  err.renewalRequired = true;
  return err;
}

function needsRenewal(err) {
  return err?.oauthCode === "invalid_grant" || /expired|revoked|invalid_grant/i.test(err?.message || "");
}

async function markRenewalRequired(tokens, err) {
  const next = {
    ...tokens,
    renewal_required: true,
    renewal_reason: err?.message || "Authorization expired or was revoked",
    renewal_detected_at: Date.now(),
  };
  delete next.access_token;
  delete next.expires_at;
  await writeTokens(next);
}

async function apiGet(endpoint, params, tokenOrRef, { allowRetry = true } = {}) {
  const tokenRef = typeof tokenOrRef === "object" && tokenOrRef !== null ? tokenOrRef : { token: tokenOrRef };
  const accessToken = tokenRef.token;
  const u = new URL(`${API_BASE}/${endpoint}`);
  Object.entries(params || {}).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== "") u.searchParams.set(key, value);
  });
  const res = await fetch(u, { headers: { Authorization: `Bearer ${accessToken}` } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && allowRetry) {
      const refreshedToken = await getAccessToken({ forceRefresh: true, failedAccessToken: accessToken });
      if (refreshedToken && refreshedToken !== accessToken) {
        tokenRef.token = refreshedToken;
        return apiGet(endpoint, params, tokenRef, { allowRetry: false });
      }
    }
    const message = data.error?.message || data.error_description || `YouTube API request failed (${res.status})`;
    const err = new Error(message);
    err.status = res.status;
    throw err;
  }
  return data;
}

async function refreshAccessToken({ expectedRefreshToken = null, failedAccessToken = null } = {}) {
  if (refreshPromise) return refreshPromise;
  const gen = authGeneration;
  const run = (async () => {
    const tokens = await readTokens();
    if (!tokens?.refresh_token && !tokens?.access_token) return null;
    if (tokens.renewal_required) throw renewalError();
    if (!tokens.refresh_token) return tokens.access_token || null;

    const expiresAt = Number(tokens.expires_at || 0);
    if (failedAccessToken && tokens.access_token && tokens.access_token !== failedAccessToken && expiresAt > Date.now() + 60000) {
      return tokens.access_token;
    }
    if (expectedRefreshToken && tokens.refresh_token !== expectedRefreshToken && tokens.access_token && expiresAt > Date.now() + 60000) {
      return tokens.access_token;
    }

    let refreshed;
    try {
      refreshed = await tokenRequest({
        client_id: config.youtubeOAuth.clientId,
        client_secret: config.youtubeOAuth.clientSecret,
        refresh_token: tokens.refresh_token,
        grant_type: "refresh_token",
      });
    } catch (err) {
      if (!needsRenewal(err)) throw err;
      if (gen === authGeneration) await markRenewalRequired(tokens, err);
      throw renewalError();
    }
    const now = Date.now();
    const preservedRefreshExpiresAt = computeRefreshTokenExpiresAt(tokens);
    const next = {
      ...tokens,
      ...refreshed,
      refresh_token: refreshed.refresh_token || tokens.refresh_token,
      expires_at: now + ((refreshed.expires_in || 3600) * 1000),
      updated_at: now,
    };
    const refreshedExpiresIn = Number(refreshed.refresh_token_expires_in);
    if (Number.isFinite(refreshedExpiresIn) && refreshedExpiresIn > 0) {
      next.refresh_token_expires_at = now + (refreshedExpiresIn * 1000);
    } else if (refreshed.refresh_token && refreshed.refresh_token !== tokens.refresh_token) {
      delete next.refresh_token_expires_at;
      delete next.refresh_token_expires_in;
    } else if (preservedRefreshExpiresAt) {
      next.refresh_token_expires_at = preservedRefreshExpiresAt;
    }
    if (gen === authGeneration) await writeTokens(next);
    return next.access_token;
  })();
  refreshPromise = run;
  try {
    return await run;
  } finally {
    if (refreshPromise === run) refreshPromise = null;
  }
}

async function getAccessToken({ forceRefresh = false, failedAccessToken = null } = {}) {
  if (forceRefresh) return refreshAccessToken({ failedAccessToken });
  if (refreshPromise) return refreshPromise;
  const tokens = await readTokens();
  if (!tokens?.refresh_token && !tokens?.access_token) return null;
  if (tokens.renewal_required) throw renewalError();
  const expiresAt = Number(tokens.expires_at || 0);
  if (tokens.access_token && expiresAt > Date.now() + 60000) return tokens.access_token;
  if (!tokens.refresh_token) return tokens.access_token || null;
  return refreshAccessToken({ expectedRefreshToken: tokens.refresh_token });
}

function parseDuration(value) {
  const m = String(value || "").match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!m) return null;
  const days = parseInt(m[1] || "0", 10);
  const hours = parseInt(m[2] || "0", 10);
  const minutes = parseInt(m[3] || "0", 10);
  const seconds = parseInt(m[4] || "0", 10);
  return (((days * 24 + hours) * 60 + minutes) * 60) + seconds;
}

function videoUrl(id) {
  return `https://www.youtube.com/watch?v=${id}`;
}

function bestThumbnail(thumbnails = {}) {
  return thumbnails.maxres?.url || thumbnails.standard?.url || thumbnails.high?.url || thumbnails.medium?.url || thumbnails.default?.url || null;
}

async function mapLimit(items, limit, fn) {
  const results = [];
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = items[index++];
      results.push(await fn(current));
    }
  });
  await Promise.all(workers);
  return results;
}

export async function status(req) {
  const tokens = await readTokens();
  const hasCredentials = Boolean(tokens?.refresh_token || tokens?.access_token);
  return {
    configured: isConfigured(),
    connected: hasCredentials && !tokens?.renewal_required,
    hasCredentials,
    renewalRequired: Boolean(tokens?.renewal_required),
    scopes: tokens?.scope ? String(tokens.scope).split(/\s+/).filter(Boolean) : [],
    updatedAt: tokens?.updated_at || tokens?.created_at || null,
    refreshTokenExpiresAt: computeRefreshTokenExpiresAt(tokens),
    redirectUri: redirectUri(req),
  };
}

export function authUrl(req) {
  if (!isConfigured()) throw new Error("Set YOUTUBE_OAUTH_CLIENT_ID and YOUTUBE_OAUTH_CLIENT_SECRET first");
  const state = crypto.randomBytes(18).toString("base64url");
  pendingStates.set(state, { createdAt: Date.now() });
  for (const [key, value] of pendingStates) {
    if (Date.now() - value.createdAt > 10 * 60 * 1000) pendingStates.delete(key);
  }
  const u = new URL(AUTH_URL);
  u.searchParams.set("client_id", config.youtubeOAuth.clientId);
  u.searchParams.set("redirect_uri", redirectUri(req));
  u.searchParams.set("response_type", "code");
  u.searchParams.set("scope", SCOPES.join(" "));
  u.searchParams.set("access_type", "offline");
  u.searchParams.set("prompt", "consent");
  u.searchParams.set("state", state);
  return u.toString();
}

export async function finishAuth(req) {
  const { code, state, error } = req.query || {};
  if (error) throw new Error(String(error));
  if (!code || !state || !pendingStates.has(state)) throw new Error("OAuth state did not match. Start the YouTube connection again.");
  pendingStates.delete(state);
  const tokens = await tokenRequest({
    code,
    client_id: config.youtubeOAuth.clientId,
    client_secret: config.youtubeOAuth.clientSecret,
    redirect_uri: redirectUri(req),
    grant_type: "authorization_code",
  });
  authGeneration += 1;
  refreshPromise = null;
  const existing = await readTokens();
  const reusableRefreshToken = existing?.renewal_required ? null : existing?.refresh_token;
  const now = Date.now();
  const preservedRefreshExpiresAt = !tokens.refresh_token ? computeRefreshTokenExpiresAt(existing) : null;
  const next = {
    ...existing,
    ...tokens,
    refresh_token: tokens.refresh_token || reusableRefreshToken,
    expires_at: now + ((tokens.expires_in || 3600) * 1000),
    created_at: tokens.refresh_token ? now : (existing?.created_at || now),
    updated_at: now,
  };
  const refreshExpiresIn = Number(tokens.refresh_token_expires_in);
  if (Number.isFinite(refreshExpiresIn) && refreshExpiresIn > 0) {
    next.refresh_token_expires_at = now + (refreshExpiresIn * 1000);
  } else if (tokens.refresh_token) {
    delete next.refresh_token_expires_at;
    delete next.refresh_token_expires_in;
  } else if (preservedRefreshExpiresAt) {
    next.refresh_token_expires_at = preservedRefreshExpiresAt;
  }
  if (!next.refresh_token) throw new Error("Google did not return a refresh token. Use Connect YouTube again and approve offline access.");
  delete next.renewal_required;
  delete next.renewal_reason;
  delete next.renewal_detected_at;
  await writeTokens(next);
}

export async function logout() {
  authGeneration += 1;
  refreshPromise = null;
  const tokens = await readTokens();
  const token = tokens?.refresh_token || tokens?.access_token;
  if (token) {
    await fetch(REVOKE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }),
    }).catch(() => {});
  }
  await deleteTokens();
}

export async function recommendations() {
  if (!isConfigured()) throw new Error("YouTube OAuth is not configured");
  const accessToken = await getAccessToken();
  if (!accessToken) {
    const err = new Error("YouTube is not connected");
    err.status = 401;
    throw err;
  }
  const tokenRef = { token: accessToken };

  const subData = await apiGet("subscriptions", {
    part: "snippet,contentDetails",
    mine: "true",
    order: "unread",
    maxResults: 50,
  }, tokenRef);
  const subscriptions = (subData.items || [])
    .filter((item) => item.snippet?.resourceId?.channelId)
    .slice(0, config.youtubeOAuth.maxChannels);
  const channelIds = subscriptions.map((item) => item.snippet.resourceId.channelId);
  if (!channelIds.length) return { generatedAt: Date.now(), source: "subscriptions", items: [] };

  const channelData = await apiGet("channels", {
    part: "snippet,contentDetails",
    id: channelIds.join(","),
    maxResults: 50,
  }, tokenRef);
  const channels = new Map((channelData.items || []).map((channel) => [channel.id, channel]));
  const uploadPlaylists = subscriptions
    .map((sub, subscriptionIndex) => {
      const channel = channels.get(sub.snippet.resourceId.channelId);
      return {
        subscriptionIndex,
        channelId: sub.snippet.resourceId.channelId,
        channelTitle: sub.snippet.title,
        uploadsId: channel?.contentDetails?.relatedPlaylists?.uploads,
      };
    })
    .filter((item) => item.uploadsId);

  const playlistPages = await mapLimit(uploadPlaylists, 4, async (channel) => {
    try {
      const page = await apiGet("playlistItems", {
        part: "snippet,contentDetails",
        playlistId: channel.uploadsId,
        maxResults: config.youtubeOAuth.perChannel,
      }, tokenRef);
      return (page.items || []).map((item, itemIndex) => ({
        subscriptionIndex: channel.subscriptionIndex,
        itemIndex,
        channelId: channel.channelId,
        channelTitle: channel.channelTitle,
        videoId: item.contentDetails?.videoId || item.snippet?.resourceId?.videoId,
        title: item.snippet?.title,
        publishedAt: item.contentDetails?.videoPublishedAt || item.snippet?.publishedAt,
        thumbnail: bestThumbnail(item.snippet?.thumbnails),
      }));
    } catch (err) {
      if (err?.renewalRequired) throw err;
      console.warn("[youtube-oauth] skipped uploads playlist:", channel.channelTitle, err.message);
      return [];
    }
  });
  const candidates = playlistPages.flat().filter((item) => item.videoId && item.title && item.title !== "Deleted video" && item.title !== "Private video");
  const ids = [...new Set(candidates.map((item) => item.videoId))];
  if (!ids.length) return { generatedAt: Date.now(), source: "subscriptions", items: [] };

  const idBatches = [];
  for (let start = 0; start < ids.length; start += 50) idBatches.push(ids.slice(start, start + 50));
  const videoPages = await mapLimit(idBatches, 3, (batch) => apiGet("videos", {
    part: "snippet,contentDetails,statistics,liveStreamingDetails,status",
    id: batch.join(","),
    maxResults: 50,
  }, tokenRef));
  const details = new Map(videoPages.flatMap((page) => page.items || []).map((item) => [item.id, item]));
  const now = Date.now();
  const items = candidates
    .map((candidate) => {
      const detail = details.get(candidate.videoId);
      if (!detail || detail.status?.privacyStatus !== "public") return null;
      const publishedAt = detail.snippet?.publishedAt || candidate.publishedAt;
      const publishedMs = Date.parse(publishedAt || "") || 0;
      const ageHours = publishedMs ? Math.max(1, (now - publishedMs) / 36e5) : 9999;
      const views = parseInt(detail.statistics?.viewCount || "0", 10) || 0;
      const categoryId = String(detail.snippet?.categoryId || "other");
      const duration = parseDuration(detail.contentDetails?.duration);
      const live = detail.snippet?.liveBroadcastContent === "live" || Boolean(detail.liveStreamingDetails?.actualStartTime && !detail.liveStreamingDetails?.actualEndTime);
      const upcoming = detail.snippet?.liveBroadcastContent === "upcoming";
      return {
        id: candidate.videoId,
        title: detail.snippet?.title || candidate.title,
        channelTitle: detail.snippet?.channelTitle || candidate.channelTitle,
        channelId: candidate.channelId,
        categoryId,
        categoryTitle: VIDEO_CATEGORIES.get(categoryId) || "Other",
        publishedAt,
        duration,
        thumbnail: bestThumbnail(detail.snippet?.thumbnails) || candidate.thumbnail,
        url: videoUrl(candidate.videoId),
        viewCount: views,
        isLive: live,
        isUpcoming: upcoming,
        score: (candidate.subscriptionIndex * -200) + (candidate.itemIndex * -20) + (live ? 1000 : 0) + (Math.log10(views + 10) * 12) - ageHours,
      };
    })
    .filter((item) => item && (item.isLive || item.isUpcoming || Number(item.duration || 0) > 180))
    .sort((a, b) => b.score - a.score)
    .slice(0, config.youtubeOAuth.maxVideos)
    .map(({ score, ...item }) => item);

  return {
    generatedAt: Date.now(),
    source: "subscriptions",
    items,
  };
}
