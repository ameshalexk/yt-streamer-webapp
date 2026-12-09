import test from "node:test";
import assert from "node:assert/strict";
import {
  createAudiobookProgressStore, AUDIOBOOK_BOOKMARK_KEY, AUDIOBOOK_OWNER_KEY, AUDIOBOOK_PROGRESS_KEY,
} from "../public/audiobook-storage.js";

function memoryStorage(seed = {}) {
  const values = new Map(Object.entries(seed));
  return {
    getItem: key => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
    values,
  };
}
const record = (editionId, position) => ({
  modern: { version: 2, editionId, activeSectionId: `${editionId}-01`, chapters: { [`${editionId}-01`]: { position, finished: false, intervals: [] } } },
  legacy: { version: 1, editionId, sectionId: `${editionId}-01`, position },
});

test("new active session fences stale saves; sequential rewind is accepted", () => {
  const storage = memoryStorage();
  const stale = createAudiobookProgressStore({ storage, sessionId: "tab-a" });
  const active = createAudiobookProgressStore({ storage, sessionId: "tab-b" });
  stale.claimPlayback();
  active.claimPlayback();
  const checkpoint = active.save(record("book", 720));
  assert.equal(checkpoint.saved, true);
  assert.equal(stale.save(record("book", 240)).reason, "stale-session");
  assert.equal(active.save(record("book", 180)).sequence, checkpoint.sequence + 1);
  const reopened = createAudiobookProgressStore({ storage, sessionId: "tab-c" });
  assert.equal(reopened.peek("book").modern.chapters["book-01"].position, 180);
  assert.equal(reopened.peek("book").legacy.position, 180);
});

test("older delayed save from current session cannot follow a newer checkpoint", () => {
  const storage = memoryStorage();
  const store = createAudiobookProgressStore({ storage, sessionId: "tab" });
  store.claimPlayback();
  const older = store.nextOrder();
  const newer = store.nextOrder();
  assert.equal(store.save({ ...record("book", 720), order: newer }).saved, true);
  assert.equal(store.save({ ...record("book", 240), order: older }).reason, "out-of-order");
  assert.equal(store.peek("book").modern.chapters["book-01"].position, 720);
  const previousClaim = store.nextOrder();
  store.claimPlayback();
  assert.equal(store.save({ ...record("book", 240), order: previousClaim }).reason, "out-of-order");
});

test("legacy bookmark migrates through peek and malformed records do not hide other editions", () => {
  const storage = memoryStorage({ [AUDIOBOOK_BOOKMARK_KEY]: JSON.stringify({ version: 1, editionId: "legacy", sectionId: "legacy-03", position: 42 }) });
  const store = createAudiobookProgressStore({ storage, sessionId: "migration" });
  assert.equal(store.peek("legacy").legacy.position, 42);
  store.claimPlayback();
  store.save(record("new-book", 9));
  storage.setItem(AUDIOBOOK_PROGRESS_KEY, "{");
  assert.equal(store.peek("new-book").modern.chapters["new-book-01"].position, 9);
  assert.equal(store.peek("legacy").legacy.position, 42);
  assert.equal(store.peek("missing").modern, null);
  const reopened = createAudiobookProgressStore({ storage, sessionId: "reopened" });
  assert.equal(reopened.peek("legacy").legacy.position, 42);
});

test("a partial compatibility write does not replace the committed v2 bookmark", () => {
  const disk = memoryStorage();
  let quota = false;
  const storage = {
    getItem: disk.getItem,
    setItem(key, value) {
      if (quota && key.startsWith(AUDIOBOOK_BOOKMARK_KEY)) throw new Error("quota");
      disk.setItem(key, value);
    },
  };
  const store = createAudiobookProgressStore({ storage });
  store.claimPlayback();
  store.save(record("book", 240));
  quota = true;
  assert.equal(store.save(record("book", 720)).sessionOnly, true);
  const reopened = createAudiobookProgressStore({ storage: disk });
  assert.equal(reopened.peek("book").legacy.position, 720);
  assert.equal(reopened.peek("book").modern.chapters["book-01"].position, 720);
});

test("storage exceptions preserve in-session reads and report session-only status", () => {
  const throwing = {
    getItem() { return null; },
    setItem() { throw new Error("quota"); },
  };
  const store = createAudiobookProgressStore({ storage: throwing, sessionId: "private" });
  store.claimPlayback();
  const result = store.save(record("book", 60));
  assert.equal(result.sessionOnly, true);
  assert.equal(store.getStatus().sessionOnly, true);
  assert.match(store.getStatus().message, /session only/i);
  assert.equal(store.peek("book").modern.chapters["book-01"].position, 60);
  const facade = store.getStorage();
  facade.setItem("rate", "1.5");
  assert.equal(facade.getItem("rate"), "1.5");
});

test("failed writes remain authoritative over older disk data; absent storage is session-only", () => {
  const old = record("book", 12);
  const disk = memoryStorage({ [AUDIOBOOK_PROGRESS_KEY]: JSON.stringify(old.modern) });
  const quotaStorage = { getItem: key => disk.getItem(key), setItem() { throw new Error("quota"); } };
  const store = createAudiobookProgressStore({ storage: quotaStorage, sessionId: "tab" });
  assert.equal(store.getStatus().sessionOnly, false);
  store.claimPlayback();
  store.save(record("book", 720));
  assert.equal(store.peek("book").modern.chapters["book-01"].position, 720);

  const unavailable = createAudiobookProgressStore({ storage: null, sessionId: "no-storage" });
  assert.equal(unavailable.getStatus().sessionOnly, true);
});

test("invalid scoped values fall back to valid globals and changed same-edition v1 rollback wins", () => {
  const storage = memoryStorage({
    [`${AUDIOBOOK_PROGRESS_KEY}:book`]: JSON.stringify({ version: 1, editionId: "book" }),
    [`${AUDIOBOOK_BOOKMARK_KEY}:book`]: JSON.stringify({ version: 1, editionId: "other", position: 999 }),
    [AUDIOBOOK_PROGRESS_KEY]: JSON.stringify({ version: 2, editionId: "book", activeSectionId: "book-01", chapters: {} }),
    [AUDIOBOOK_BOOKMARK_KEY]: JSON.stringify({ version: 1, editionId: "book", sectionId: "book-01", position: 12 }),
  });
  const store = createAudiobookProgressStore({ storage, sessionId: "tab" });
  assert.equal(store.peek("book").modern.version, 2);
  assert.equal(store.peek("book").legacy.position, 12);

  const saved = record("book", 720);
  saved.modern.legacyMirror = saved.legacy;
  store.claimPlayback();
  const fence = storage.getItem("ytStreamerAudiobookProgressOwnerV1");
  store.save(saved);
  assert.equal(storage.getItem("ytStreamerAudiobookProgressOwnerV1"), fence, "save must not rewrite the owner fence");
  storage.setItem(AUDIOBOOK_BOOKMARK_KEY, JSON.stringify({ ...saved.legacy, position: 180 }));
  assert.equal(store.peek("book").legacy.position, 180);
});

test("old v1/v2 browser keys remain readable", () => {
  const modern = { version: 2, editionId: "book", activeSectionId: "book-02", chapters: {} };
  const legacy = { version: 1, editionId: "book", sectionId: "book-02", position: 90 };
  const storage = memoryStorage({ [AUDIOBOOK_PROGRESS_KEY]: JSON.stringify(modern), [AUDIOBOOK_BOOKMARK_KEY]: JSON.stringify(legacy) });
  const store = createAudiobookProgressStore({ storage });
  assert.deepEqual(store.peek("book"), { modern, legacy });
});

test("recovered ownership write clears dirty flag so a newer tab still fences stale saves", () => {
  const disk = memoryStorage();
  let failOnce = true;
  const oldStorage = {
    getItem: disk.getItem,
    setItem(key, value) {
      if (failOnce && key === AUDIOBOOK_OWNER_KEY) {
        failOnce = false;
        throw new Error("transient quota error");
      }
      disk.setItem(key, value);
    },
  };
  const oldTab = createAudiobookProgressStore({ storage: oldStorage, sessionId: "tab-old" });
  const newTab = createAudiobookProgressStore({ storage: disk, sessionId: "tab-new" });

  // First ownership write throws once, marking AUDIOBOOK_OWNER_KEY dirty.
  assert.equal(oldTab.claimPlayback().sessionOnly, true);
  // Storage recovers and old tab reclaims successfully.
  oldTab.claimPlayback();
  // New tab claims ownership and saves at position 120.
  newTab.claimPlayback();
  assert.equal(newTab.save(record("book", 120)).saved, true);

  // Old tab attempts to save at 30; must be rejected as stale-session.
  const staleSave = oldTab.save(record("book", 30));
  assert.equal(staleSave.saved, false);
  assert.equal(staleSave.reason, "stale-session");

  const reopened = createAudiobookProgressStore({ storage: disk, sessionId: "tab-check" });
  assert.equal(reopened.peek("book").modern.chapters["book-01"].position, 120);
  assert.equal(reopened.peek("book").legacy.position, 120);
});
