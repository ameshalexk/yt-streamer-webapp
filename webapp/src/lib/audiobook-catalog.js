const FEED_URL = "https://librivox.org/rss/509";
const EDITION_ID = "librivox-509";
const MAX_FEED_BYTES = 1024 * 1024;
const CACHE_MS = 5 * 60 * 1000;

function decodeXml(value) {
  return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_match, entity) => {
      const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
      if (entity[0] !== "#") return named[entity.toLowerCase()] ?? "";
      const number = entity[1].toLowerCase() === "x" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return Number.isInteger(number) && number >= 0 && number <= 0x10ffff ? String.fromCodePoint(number) : "�";
    }).trim();
}

function textTag(item, tag) {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = item.match(new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}\\s*>`, "i"));
  return match ? decodeXml(match[1]) : "";
}

function parseDuration(value) {
  if (!/^\d+(?::\d{2}){1,2}$/.test(value)) return null;
  const parts = value.split(":").map(Number);
  return parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1];
}

export function parseLibriVoxFeed(xml) {
  const channel = typeof xml === "string" && xml.match(/<channel\b[^>]*>([\s\S]*?)<\/channel\s*>/i)?.[1];
  if (!channel || !/<rss\b/i.test(xml)) throw new Error("Invalid LibriVox RSS feed");
  const header = channel.split(/<item\b/i, 1)[0];
  const book = textTag(header, "title").match(/^(.+?) by (.+?)(?: \([\d\s–-]+\))?$/);
  if (!book) throw new Error("LibriVox feed is missing the book credit");
  const edition = {
    id: EDITION_ID,
    sourceUrl: FEED_URL,
    catalogUrl: textTag(header, "link"),
    title: book[1].split(":")[0],
    author: book[2],
    language: textTag(header, "language"),
  };
  const sections = [];
  const ids = new Set();
  for (const match of channel.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item\s*>/gi)) {
    const item = match[1];
    const numberText = textTag(item, "itunes:episode");
    const number = Number(numberText);
    const title = textTag(item, "title");
    const durationSeconds = parseDuration(textTag(item, "itunes:duration"));
    const reader = textTag(item.replace(/<!--[\s\S]*?-->/g, ""), "reader");
    const enclosure = item.match(/<enclosure\b[^>]*\burl\s*=\s*(["'])(.*?)\1[^>]*>/i)?.[2] ?? "";
    let safeEnclosure = null;
    try {
      const url = new URL(decodeXml(enclosure));
      if (url.protocol === "https:" && /\.mp3$/i.test(url.pathname) && !url.username && !url.password) safeEnclosure = url.href;
    } catch { /* invalid enclosure */ }
    if (!/^\d+$/.test(numberText) || !Number.isSafeInteger(number) || ids.has(number)
        || !title || !safeEnclosure) {
      throw new Error("LibriVox feed has invalid or duplicate sections");
    }
    ids.add(number);
    sections.push({
      id: `${edition.id}-${String(number).padStart(2, "0")}`,
      number: String(number).padStart(2, "0"),
      title,
      durationSeconds: Number.isSafeInteger(durationSeconds) && durationSeconds > 0 ? durationSeconds : null,
      ...(reader ? {reader} : {}),
      enclosureUrl: safeEnclosure,
    });
  }
  if (!sections.length) throw new Error("LibriVox feed has no sections");
  return { edition, sections };
}

async function readFeed(response) {
  if (!/^(application\/(?:rss\+xml|xml)|text\/xml)\b/i.test(response.headers.get("content-type") || "")) {
    await response.body?.cancel();
    throw new Error("LibriVox did not return RSS metadata");
  }
  const decoder = new TextDecoder();
  let xml = "";
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_FEED_BYTES) throw new Error("LibriVox feed is too large");
    xml += decoder.decode(chunk, { stream: true });
  }
  return xml + decoder.decode();
}

export function createAudiobookCatalog({ fetchImpl = globalThis.fetch, now = Date.now, timeoutMs = 8000 } = {}) {
  let cache = null;
  let fetchedAt = 0;
  let request;
  async function refresh() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(FEED_URL, {
        signal: controller.signal,
        redirect: "error",
        headers: { accept: "application/rss+xml, application/xml, text/xml" },
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`LibriVox feed returned HTTP ${response.status}`);
      }
      cache = parseLibriVoxFeed(await readFeed(response));
      fetchedAt = now();
      return cache;
    } finally {
      clearTimeout(timer);
    }
  }
  return { async read() {
    if (cache && now() - fetchedAt < CACHE_MS) return cache;
    request ??= refresh().finally(() => { request = undefined; });
    return request;
  } };
}

export function createAudiobookCatalogHandler(service) {
  return async (_req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      res.json(await service.read());
    } catch {
      res.status(503).json({ error: "Audiobook catalog is temporarily unavailable. Retry to load this edition." });
    }
  };
}
