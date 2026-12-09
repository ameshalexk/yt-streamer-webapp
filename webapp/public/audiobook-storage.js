// Profile-local audiobook persistence with a per-tab write fence. A tab may
// claim ownership only after user playback/selection; older tabs can still
// render and play, but their delayed checkpoints and unload handlers cannot
// overwrite the newer owner's bookmark. Web Storage has no compare-and-swap:
// the fence rejects saves that observe a newer claim, but cannot make several
// keys transactional against an interleaving claim in another browsing context.
export const AUDIOBOOK_BOOKMARK_KEY = "ytStreamerAudiobookBookmark";
export const AUDIOBOOK_PROGRESS_KEY = "ytStreamerAudiobookProgressV2";
export const AUDIOBOOK_OWNER_KEY = "ytStreamerAudiobookProgressOwnerV1";
const scopedProgressKey = editionId => `${AUDIOBOOK_PROGRESS_KEY}:${encodeURIComponent(editionId)}`;
const scopedBookmarkKey = editionId => `${AUDIOBOOK_BOOKMARK_KEY}:${encodeURIComponent(editionId)}`;
const validEditionId = id => typeof id === "string" && /^[\w-]{1,128}$/.test(id);
const belongsTo = (sectionId, editionId) => typeof sectionId === "string" && sectionId.startsWith(editionId + "-");
const validRecord = (record, version, editionId) => {
  if (record?.version !== version || record.editionId !== editionId) return false;
  if (version === 1) return belongsTo(record.sectionId, editionId) && Number.isFinite(record.position) && record.position >= 0;
  return belongsTo(record.activeSectionId, editionId) && !!record.chapters && typeof record.chapters === "object" &&
    !Array.isArray(record.chapters);
};

function parse(storage, key) {
  try {
    const value = storage.getItem(key);
    return value == null ? null : JSON.parse(value);
  } catch { return null; }
}

function editionRecords(storage, editionId) {
  const validModern = value => validRecord(value, 2, editionId) ? value : null;
  const validLegacy = value => validRecord(value, 1, editionId) ? value : null;
  const scopedModern = validModern(parse(storage, scopedProgressKey(editionId)));
  const globalModern = validModern(parse(storage, AUDIOBOOK_PROGRESS_KEY));
  const scopedLegacy = validLegacy(parse(storage, scopedBookmarkKey(editionId)));
  const globalLegacy = validLegacy(parse(storage, AUDIOBOOK_BOOKMARK_KEY));
  const different = (a, b) => a?.sectionId !== b?.sectionId || a?.position !== b?.position || !!a?.finished !== !!b?.finished;
  const mirror = validLegacy(scopedModern?.legacyMirror);
  // A successful scoped v2 write includes its matching bookmark. A previous
  // v1 projection left behind after quota failure must not undo that write.
  const rollback = globalLegacy && scopedLegacy && different(globalLegacy, scopedLegacy) &&
    different(globalLegacy, globalModern?.legacyMirror) && different(globalLegacy, mirror);
  const legacy = rollback ? globalLegacy : mirror || scopedLegacy || globalLegacy;
  const modern = scopedModern || globalModern;
  return { modern, legacy };
}

export function createAudiobookProgressStore({
  storage,
  sessionId = globalThis.crypto?.randomUUID?.() || `tab-${Date.now()}-${Math.random().toString(36).slice(2)}`,
} = {}) {
  if (storage === undefined) {
    try { storage = globalThis.localStorage; } catch { storage = null; }
  }
  const memory = new Map();
  let ownerInMemory = null;
  let sequence = 0;
  let orderCounter = 0;
  let storageFailed = false;
  const dirty = new Set();
  const markFailed = () => { storageFailed = true; };
  if (!storage) markFailed();
  const getRaw = key => {
    if (dirty.has(key)) return memory.get(key) ?? null;
    try { const value = storage?.getItem(key); if (value != null) memory.set(key, value); return value ?? memory.get(key) ?? null; }
    catch { markFailed(); return memory.get(key) ?? null; }
  };
  const setRaw = (key, value) => {
    memory.set(key, String(value));
    try { if (!storage) throw new Error("storage unavailable"); storage.setItem(key, String(value)); dirty.delete(key); return true; }
    catch { dirty.add(key); markFailed(); return false; }
  };
  const storageFacade = Object.freeze({
    getItem: key => getRaw(key),
    setItem: (key, value) => { setRaw(key, value); },
    removeItem: key => { memory.delete(key); try { storage?.removeItem(key); } catch { markFailed(); } },
  });
  const status = () => ({ sessionOnly: storageFailed, message: storageFailed ? "Progress is saved for this session only; browser storage is unavailable." : "Progress is saved in this browser profile." });

  function peek(editionId) {
    if (!validEditionId(editionId)) return { modern: null, legacy: null };
    return editionRecords(storageFacade, editionId);
  }
  function read(catalog) {
    const records = peek(catalog?.edition?.id);
    return { ...records, ...status() };
  }
  function claimPlayback() {
    const previous = parse({ getItem: key => getRaw(key) }, AUDIOBOOK_OWNER_KEY) || ownerInMemory;
    const previousClaim = Number.isSafeInteger(previous?.claimedAt) ? previous.claimedAt : 0;
    const claimedAt = Math.max(Date.now(), previousClaim + 1);
    ownerInMemory = { sessionId, claimedAt };
    sequence = ++orderCounter;
    const saved = setRaw(AUDIOBOOK_OWNER_KEY, JSON.stringify(ownerInMemory));
    return { claimedAt, previousOwner: previous?.sessionId, sessionOnly: !saved || storageFailed };
  }
  function nextOrder() { orderCounter += 1; return orderCounter; }

  function preserveLegacyEdition(globalKey, scopedKey, version, currentEdition) {
    const previous = parse(storageFacade, globalKey);
    if (!validEditionId(previous?.editionId) || previous.editionId === currentEdition ||
        !validRecord(previous, version, previous.editionId)) return true;
    const key = scopedKey(previous.editionId);
    const existing = parse(storageFacade, key);
    if (validRecord(existing, version, previous.editionId) && !dirty.has(key)) return true;
    // Persist a pre-library global record before a different edition takes
    // over that compatibility key. Avoid discarding it if copying fails.
    return setRaw(key, JSON.stringify(previous));
  }

  function save({ modern, legacy, order = nextOrder() } = {}) {
    if (!ownerInMemory) return { saved: false, reason: "not-owner", ...status() };
    const owner = parse({ getItem: key => getRaw(key) }, AUDIOBOOK_OWNER_KEY);
    if (owner?.sessionId !== sessionId || Number(owner.claimedAt) !== ownerInMemory.claimedAt) {
      return { saved: false, reason: "stale-session", ...status() };
    }
    if (!Number.isSafeInteger(order) || order <= sequence) {
      return { saved: false, reason: "out-of-order", ...status() };
    }
    sequence = order;
    orderCounter = Math.max(orderCounter, order);
    let wrote = true;
    if (modern?.version === 2 && validEditionId(modern.editionId)) {
      const matchingLegacy = legacy?.version === 1 && legacy.editionId === modern.editionId;
      const encoded = JSON.stringify(matchingLegacy ? { ...modern, legacyMirror: legacy } : modern);
      wrote = setRaw(scopedProgressKey(modern.editionId), encoded) && wrote;
      if (preserveLegacyEdition(AUDIOBOOK_PROGRESS_KEY, scopedProgressKey, 2, modern.editionId)) {
        wrote = setRaw(AUDIOBOOK_PROGRESS_KEY, encoded) && wrote;
      } else wrote = false;
    }
    if (legacy?.version === 1 && validEditionId(legacy.editionId)) {
      const encoded = JSON.stringify(legacy);
      wrote = setRaw(scopedBookmarkKey(legacy.editionId), encoded) && wrote;
      if (preserveLegacyEdition(AUDIOBOOK_BOOKMARK_KEY, scopedBookmarkKey, 1, legacy.editionId)) {
        wrote = setRaw(AUDIOBOOK_BOOKMARK_KEY, encoded) && wrote;
      } else wrote = false;
    }
    return { saved: wrote, sequence, ...status() };
  }
  return Object.freeze({
    sessionId, read, peek, claimPlayback, nextOrder, save, getStorage: () => storageFacade,
    getStatus: status,
  });
}
