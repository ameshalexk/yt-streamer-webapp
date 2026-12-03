import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { AUDIOBOOK_EDITIONS, createAudiobookCatalog, createAudiobookCatalogHandler, createAudiobookCatalogSummaryHandler, parseLibriVoxFeed } from "../src/lib/audiobook-catalog.js";

const feed = await fs.readFile(new URL("./fixtures/librivox-509.xml", import.meta.url), "utf8");

function responseCapture() {
  return {
    statusCode: 200, headers: {}, body: undefined,
    set(name, value) { this.headers[name] = value; return this; },
    status(value) { this.statusCode = value; return this; },
    json(value) { this.body = value; return this; },
  };
}

test("captured feed parses into the current ordered 81-section metadata catalog", () => {
  const result = parseLibriVoxFeed(feed);
  assert.equal(result.edition.id, "librivox-509");
  assert.equal(result.edition.title, "Thus Spake Zarathustra");
  assert.equal(result.edition.author, "Friedrich Nietzsche");
  assert.equal(result.edition.language, "en");
  assert.equal(result.sections.length, 81);
  assert.deepEqual(result.sections[0], {
    id: "librivox-509-00", number: "00", title: "Zarathustra's Prologue",
    durationSeconds: 2129,
    enclosureUrl: "https://www.archive.org/download/zarathustra_0809_librivox/zarathustra_00_nietzsche_common_64kb.mp3",
  });
  assert.deepEqual(result.sections[1], {
    id: "librivox-509-01", number: "01", title: "Part 1: I. The Three Metamorphoses",
    durationSeconds: 320,
    enclosureUrl: "https://www.archive.org/download/zarathustra_0809_librivox/zarathustra_01_nietzsche_common_64kb.mp3",
  });
  assert.deepEqual(result.sections[80], {
    id: "librivox-509-80", number: "80", title: "Part 4: LXXX. The Sign",
    durationSeconds: 512,
    enclosureUrl: "https://www.archive.org/download/zarathustra_0809_librivox/zarathustra_80_nietzsche_common_64kb.mp3",
  });
  assert.equal(result.sections.reduce((sum, section) => sum + section.durationSeconds, 0), 45566);
  assert.ok(result.sections.every((section) => section.enclosureUrl.startsWith("https://")));
});

test("feed service deduplicates concurrent reads and refreshes expired metadata", async () => {
  let calls = 0;
  let now = 0;
  const service = createAudiobookCatalog({ now: () => now, fetchImpl: async (url, options) => {
    calls += 1;
    assert.equal(url, "https://librivox.org/rss/509");
    assert.equal(options.redirect, "error");
    return new Response(feed, { headers: { "content-type": "application/rss+xml" } });
  } });
  const [first, concurrent] = await Promise.all([service.read(), service.read()]);
  assert.equal(first.sections[0].number, "00");
  assert.equal(concurrent, first);
  await service.read();
  assert.equal(calls, 1);
  await service.read(undefined, { refresh: true });
  assert.equal(calls, 1, "explicit refresh has a cooldown");
  now += 11000;
  await service.read(undefined, { refresh: true });
  assert.equal(calls, 2);
  now += 6 * 60 * 1000;
  const refreshed = await service.read();
  assert.equal(calls, 3);
  assert.equal(refreshed.sections[80].number, "80");
});

test("catalog endpoint times out and a retry can reload the edition", async () => {
  let calls = 0;
  const service = createAudiobookCatalog({ timeoutMs: 10, fetchImpl: async (_url, { signal }) => {
    if (++calls === 1) {
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    return new Response(feed, { headers: { "content-type": "application/rss+xml" } });
  } });
  const handler = createAudiobookCatalogHandler(service);
  const first = responseCapture();
  await handler({}, first);
  assert.equal(first.statusCode, 503);
  assert.match(first.body.error, /Retry/);
  const retried = responseCapture();
  await handler({}, retried);
  assert.equal(retried.statusCode, 200);
  assert.equal(retried.body.sections.length, 81);
});

test("parser keeps publisher ordering and isolates duplicate section numbers", () => {
  let index = 0;
  const items = feed.match(/<item>[\s\S]*?<\/item>/g);
  const reordered = feed.replace(/<item>[\s\S]*?<\/item>/g, (item) => {
    const current = index++;
    return current < 2 ? items[1 - current] : item;
  });
  const result = parseLibriVoxFeed(reordered);
  assert.deepEqual(result.sections.slice(0, 2).map((section) => section.number), ["01", "00"]);
  const changed = feed.replace("<![CDATA[0]]>", "<![CDATA[2]]>");
  const ambiguous = parseLibriVoxFeed(changed).sections;
  assert.ok(ambiguous.filter(({ number }) => number === "02").every(({ enclosureUrl }) => enclosureUrl === null));
  assert.equal(ambiguous.find(({ number }) => number === "01").id, "librivox-509-01");
  assert.throws(() => parseLibriVoxFeed("not XML"), /Invalid LibriVox RSS/);
});

test("optional reader and unknown duration are represented without inventing metadata",()=>{
  const changed=feed.replace("<!--<reader>file element=reader</reader> -->","<reader>Reader &amp; Friend</reader>").replace("<![CDATA[00:35:29]]>","");
  const result=parseLibriVoxFeed(changed);
  assert.equal(result.sections[0].reader,"Reader & Friend");
  assert.equal(result.sections[0].durationSeconds,null);
  assert.equal(result.sections[1].reader,undefined);
});

test("only recognized Internet Archive MP3 enclosure URLs become playable", () => {
  const untrusted = feed.replace("https://www.archive.org/download/zarathustra_0809_librivox/zarathustra_00_nietzsche_common_64kb.mp3", "https://archive.org.evil.test/download/book/chapter.mp3");
  assert.equal(parseLibriVoxFeed(untrusted).sections[0].enclosureUrl, null);
  const malformedDuration = feed.replace("00:35:29", "00:88:99");
  assert.equal(parseLibriVoxFeed(malformedDuration).sections[0].durationSeconds, null);
});

test("curated catalog includes a verified second public LibriVox edition and keeps the seed stable", async () => {
  const synthetic = await fs.readFile(new URL("./fixtures/librivox-510-synthetic.xml", import.meta.url), "utf8");
  const realFeed = await fs.readFile(new URL("./fixtures/librivox-510.xml", import.meta.url), "utf8");
  const seed = parseLibriVoxFeed(feed);
  const second = parseLibriVoxFeed(synthetic, AUDIOBOOK_EDITIONS[1]);
  const qualified = parseLibriVoxFeed(realFeed, AUDIOBOOK_EDITIONS[1]);
  assert.deepEqual(AUDIOBOOK_EDITIONS.map(({ id }) => id), ["librivox-509", "librivox-510"]);
  assert.equal(second.edition.title, "A Tale of Two Cities");
  assert.equal(second.edition.author, "Charles Dickens");
  assert.deepEqual(second.sections.map(({ id }) => id), ["librivox-510-01", "librivox-510-02"]);
  assert.equal(second.sections[0].enclosureUrl, "https://archive.org/download/example/chapter01.mp3");
  assert.equal(second.sections[1].enclosureUrl, null, "unplayable rows remain visible with no audio URL");
  assert.equal(second.sections[1].durationSeconds, null, "missing duration stays unknown");
  assert.equal(second.sections[1].reader, undefined);
  assert.equal(seed.sections[0].id, "librivox-509-00");
  assert.equal(seed.sections[0].enclosureUrl, "https://www.archive.org/download/zarathustra_0809_librivox/zarathustra_00_nietzsche_common_64kb.mp3");
  assert.equal(qualified.sections.length, 45);
  assert.deepEqual(qualified.sections[0], {
    id: "librivox-510-01", number: "01", title: "I.I: The Period", durationSeconds: 409,
    enclosureUrl: "https://www.archive.org/download/tale_two_cities_librivox/tale_of_two_cities_01_dickens_64kb.mp3",
  });
  assert.ok(AUDIOBOOK_EDITIONS[0].aliases.includes("Thus Spoke Zarathustra"));
  assert.ok(AUDIOBOOK_EDITIONS[0].aliases.includes("Zara Thustra"));
});

test("stable edition-scoped episode identities survive title, order and mirror edits", () => {
  const baseline = parseLibriVoxFeed(feed);
  const items = [...feed.matchAll(/<item>[\s\S]*?<\/item>/g)].map((match) => match[0]);
  const changed = feed.replace(items[0], "@@FIRST@@").replace(items[1], items[0]).replace("@@FIRST@@", items[1])
    .replace("Part 1: I. The Three Metamorphoses", "A retitled chapter")
    .replace("https://www.archive.org/download/zarathustra_0809_librivox/zarathustra_01_nietzsche_common_64kb.mp3", "https://archive.org/download/other-mirror/section01.mp3");
  const updated = parseLibriVoxFeed(changed);
  assert.equal(baseline.sections[1].id, "librivox-509-01");
  assert.equal(updated.sections.find(({ number }) => number === "01").id, "librivox-509-01");
  assert.equal(updated.sections.find(({ number }) => number === "01").title, "A retitled chapter");
  assert.match(updated.sections.find(({ number }) => number === "01").enclosureUrl, /other-mirror/);
  const duplicate = parseLibriVoxFeed(feed.replace("<![CDATA[1]]></itunes:episode>", "<![CDATA[0]]></itunes:episode>"));
  assert.equal(duplicate.sections.find(({ id }) => id === "librivox-509-00"), undefined);
  assert.equal(duplicate.sections[2].id, "librivox-509-02");
});

test("a curated GUID feed ignores tracking URLs and keeps GUID identity through episode renumbering", async () => {
  const entry = { id: "librivox-99999", feedId: 99999, title: "Fixture book", author: "Fixture author",
    aliases: [], language: "en", catalogUrl: "https://librivox.org/fixture/?source=test" };
  const xml = `<rss><channel><title>Fixture book</title>
    <item><guid>publisher-recording-123</guid><itunes:episode>1</itunes:episode><itunes:duration>409</itunes:duration>
    <enclosure url="https://archive.org/download/fixture/one.mp3" /></item></channel></rss>`;
  const service = createAudiobookCatalog({
    editions: [entry, { ...entry, catalogUrl: "https://librivox.org/fixture/?source=second", sourceUrl: "https://example.org" }],
    fetchImpl: async url => {
      assert.equal(url, "https://librivox.org/rss/99999");
      return new Response(xml, { headers: { "content-type": "application/rss+xml" } });
    },
  });
  assert.equal(service.editions.length, 1);
  assert.equal(service.editions[0].catalogUrl, "https://librivox.org/fixture/");
  const [original] = (await service.read(entry.id)).sections;
  const [renumbered] = parseLibriVoxFeed(xml.replace(">1<", ">9<"), entry).sections;
  assert.equal(original.id, renumbered.id);
  assert.equal(renumbered.number, "09");
  assert.equal(renumbered.title, "Chapter 09");
  assert.equal(renumbered.durationSeconds, 409);
  const [missing] = parseLibriVoxFeed(xml.replace(/<guid>[^<]+<\/guid>/, ""), entry).sections;
  assert.notEqual(original.id, missing.id);
  assert.equal(missing.enclosureUrl, null);
});

test("catalog rejects a metadata redirect and retries without touching media or using invalid cache", async () => {
  let calls = 0;
  const service = createAudiobookCatalog({ fetchImpl: async (url, { redirect }) => {
    assert.equal(url, "https://librivox.org/rss/509");
    assert.equal(redirect, "error");
    if (++calls === 1) return new Response(null, { status: 302, headers: { location: "https://example.org" } });
    return new Response(feed, { headers: { "content-type": "application/rss+xml" } });
  } });
  await assert.rejects(service.read(), /302/);
  assert.equal((await service.read()).sections.length, 81);
});

test("summary and per-edition handlers use only configured metadata feeds", async () => {
  const synthetic = await fs.readFile(new URL("./fixtures/librivox-510-synthetic.xml", import.meta.url), "utf8");
  const calls = [];
  const service = createAudiobookCatalog({ fetchImpl: async (url) => {
    calls.push(url);
    return new Response(synthetic, { headers: { "content-type": "application/rss+xml" } });
  } });
  const summary = responseCapture();
  createAudiobookCatalogSummaryHandler(service)({}, summary);
  assert.deepEqual(summary.body.editions.map(({ id }) => id), ["librivox-509", "librivox-510"]);
  assert.ok(summary.body.editions[1].aliases.includes("Dickens"));
  const valid = responseCapture();
  await createAudiobookCatalogHandler(service, "librivox-510")({}, valid);
  assert.equal(valid.statusCode, 200);
  const unknown = responseCapture();
  await createAudiobookCatalogHandler(service, "not-allowlisted")({}, unknown);
  assert.equal(unknown.statusCode, 404);
  assert.deepEqual(calls, ["https://librivox.org/rss/510"]);
});
