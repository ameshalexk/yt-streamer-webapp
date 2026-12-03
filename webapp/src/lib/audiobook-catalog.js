import { createHash } from "node:crypto";

const MAX_FEED_BYTES = 1024 * 1024;
const CACHE_MS = 5 * 60 * 1000;
const REFRESH_COOLDOWN_MS = 10000;

// The registry is an explicit allowlist. Only these metadata feeds can be
// requested by the server; chapter media always goes directly to the browser.
export const AUDIOBOOK_EDITIONS = Object.freeze([
  Object.freeze({
    id: "librivox-509", title: "Thus Spake Zarathustra", author: "Friedrich Nietzsche",
    language: "en", aliases: ["Nietzsche", "Nietzche", "Friedrich Nietzche", "Frederick Nietzsche", "Zarathustra", "Zara Thustra", "Thus Spoke Zarathustra"],
    sourceUrl: "https://librivox.org/rss/509", catalogUrl: "https://librivox.org/thus-spake-zarathustra-by-friedrich-nietzsche/",
    feedId: 509, identity: "episode-number",
  }),
  Object.freeze({
    id: "librivox-510", title: "A Tale of Two Cities", author: "Charles Dickens",
    language: "en", aliases: ["Dickens", "Tale of Two Cities", "A Tale of Two Cities"],
    sourceUrl: "https://librivox.org/rss/510", catalogUrl: "https://librivox.org/510",
    feedId: 510, identity: "episode-number",
  }),
]);

const normalizeText = (value) => value.replace(/\s+/g, " ").trim();
const identityHash = value => createHash("sha256").update(value).digest("hex").slice(0, 24);

function canonicalEdition(edition) {
  if (!Number.isSafeInteger(edition.feedId) || edition.feedId < 1 || edition.id !== `librivox-${edition.feedId}`) {
    throw new Error("Invalid LibriVox edition in the curated catalog");
  }
  const catalogUrl = new URL(edition.catalogUrl);
  if (catalogUrl.origin !== "https://librivox.org" || catalogUrl.username || catalogUrl.password) {
    throw new Error("Invalid LibriVox catalog URL");
  }
  catalogUrl.search = "";
  catalogUrl.hash = "";
  return {
    ...edition,
    catalogUrl: catalogUrl.href,
    sourceUrl: `https://librivox.org/rss/${edition.feedId}`,
  };
}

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
  return match ? normalizeText(decodeXml(match[1])) : "";
}

function parseDuration(value) {
  if (!/^\d+(?::\d{1,2}){0,2}$/.test(value)) return null;
  const parts = value.split(":").map(Number);
  if (parts.slice(1).some(part => part > 59)) return null;
  return parts.reduce((seconds, part) => seconds * 60 + part, 0);
}

function safeEnclosure(item) {
  for (const match of item.matchAll(/<enclosure\b[^>]*\burl\s*=\s*(["'])(.*?)\1[^>]*>/gi)) {
    try {
      const url = new URL(decodeXml(match[2]));
      const host = url.hostname.toLowerCase();
      const allowedHost = host === "archive.org" || host.endsWith(".archive.org");
      if (url.protocol === "https:" && allowedHost && /^\/(?:download|\d+\/items)\/[^/]+\/.+\.mp3$/i.test(url.pathname)
          && !url.port && !url.username && !url.password && !url.search && !url.hash) return url.href;
    } catch { /* check another enclosure */ }
  }
  return null;
}

export function parseLibriVoxFeed(xml, configuredEdition = AUDIOBOOK_EDITIONS[0]) {
  const editionConfig = canonicalEdition(configuredEdition);
  const source = typeof xml === "string" && xml.replace(/<!--[\s\S]*?-->/g, "");
  const channel = source && source.match(/<channel\b[^>]*>([\s\S]*?)<\/channel\s*>/i)?.[1];
  if (!channel || !/<rss\b/i.test(xml)) throw new Error("Invalid LibriVox RSS feed");
  const header = channel.split(/<item\b/i, 1)[0];
  const feedTitle = textTag(header, "title");
  if (!feedTitle) throw new Error("LibriVox feed is missing the book title");
  const language = textTag(header, "language") || editionConfig.language;
  const edition = {
    id: editionConfig.id,
    sourceUrl: editionConfig.sourceUrl,
    catalogUrl: editionConfig.catalogUrl,
    title: editionConfig.title,
    author: editionConfig.author,
    language,
    aliases: [...editionConfig.aliases],
  };
  const sections = [];
  const counts = new Map();
  for (const match of channel.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item\s*>/gi)) {
    const item = match[1];
    const numberText = textTag(item, "itunes:episode");
    const number = Number(numberText);
    const hasNumber = /^\d+$/.test(numberText) && Number.isSafeInteger(number);
    const sectionNumber = hasNumber ? String(number).padStart(2, "0") : "—";
    const title = textTag(item, "title") || (hasNumber ? "Chapter " + sectionNumber : "Untitled chapter");
    const durationSeconds = parseDuration(textTag(item, "itunes:duration"));
    const reader = textTag(item, "reader");
    const guid = textTag(item, "guid");
    // Existing LibriVox feeds without GUIDs keep their published episode IDs.
    // A feed curated for stable GUIDs never guesses when a GUID goes missing.
    const identity = editionConfig.identity === "episode-number" ? (hasNumber ? sectionNumber : null) :
      (guid ? "guid-" + identityHash(guid) : null);
    if (identity) counts.set(identity, (counts.get(identity) || 0) + 1);
    sections.push({
      identity,
      number: sectionNumber,
      title,
      durationSeconds: Number.isSafeInteger(durationSeconds) && durationSeconds > 0 ? durationSeconds : null,
      ...(reader ? { reader } : {}),
      enclosureUrl: safeEnclosure(item),
    });
  }
  if (!sections.length) throw new Error("LibriVox feed has no sections");
  return { edition, sections: sections.map(({ identity, ...chapter }, index) => {
    if (identity && counts.get(identity) === 1) return { ...chapter, id: `${edition.id}-${identity}` };
    // This placeholder is for rendering only. It cannot receive playback or
    // replace any existing recording ID when the feed becomes ambiguous.
    return { ...chapter, id: `${edition.id}-unavailable-${index}`, enclosureUrl: null };
  }) };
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

export function createAudiobookCatalog({ fetchImpl = globalThis.fetch, now = Date.now, timeoutMs = 8000, editions = AUDIOBOOK_EDITIONS } = {}) {
  const registry = new Map();
  for (const configured of editions) {
    const edition = canonicalEdition(configured);
    if (!registry.has(edition.id)) registry.set(edition.id, edition);
  }
  const cache = new Map();
  const requests = new Map();
  async function fetchMetadata(edition) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(edition.sourceUrl, {
        signal: controller.signal,
        redirect: "error",
        headers: { accept: "application/rss+xml, application/xml, text/xml" },
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`LibriVox feed returned HTTP ${response.status}`);
      }
      const parsed = parseLibriVoxFeed(await readFeed(response), edition);
      cache.set(edition.id, { value: parsed, fetchedAt: now() });
      return parsed;
    } finally { clearTimeout(timer); }
  }
  return {
    editions: [...registry.values()].map(({ id, title, author, language, aliases, sourceUrl, catalogUrl }) =>
      ({ id, title, author, language, aliases: [...aliases], sourceUrl, catalogUrl })),
    async read(editionId = registry.keys().next().value, { refresh = false } = {}) {
      const edition = registry.get(editionId);
      if (!edition) return null;
      const entry = cache.get(editionId);
      const lifetime = refresh ? REFRESH_COOLDOWN_MS : CACHE_MS;
      if (entry && now() - entry.fetchedAt < lifetime) return entry.value;
      if (!requests.has(editionId)) requests.set(editionId, fetchMetadata(edition).finally(() => requests.delete(editionId)));
      return requests.get(editionId);
    },
  };
}

export function createAudiobookCatalogSummaryHandler(service) {
  return (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ editions: service.editions });
  };
}

export function createAudiobookCatalogHandler(service, fixedEditionId) {
  return async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const catalog = await service.read(fixedEditionId ?? req.params?.editionId, { refresh: req.query?.refresh === "1" });
      if (!catalog) return res.status(404).json({ error: "Audiobook edition not found" });
      return res.json(catalog);
    } catch {
      return res.status(503).json({ error: "Audiobook catalog is temporarily unavailable. Retry to load this edition." });
    }
  };
}
