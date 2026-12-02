import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import express from "express";
import { createAudiobookCatalog, createAudiobookCatalogHandler, parseLibriVoxFeed } from "../src/lib/audiobook-catalog.js";

const feed = await fs.readFile(new URL("./fixtures/librivox-509.xml", import.meta.url), "utf8");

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
  now += 6 * 60 * 1000;
  const refreshed = await service.read();
  assert.equal(calls, 2);
  assert.equal(refreshed.sections[80].number, "80");
});

test("HTTP catalog endpoint times out and a retry can reload the edition", async (t) => {
  let calls = 0;
  const service = createAudiobookCatalog({ timeoutMs: 10, fetchImpl: async (_url, { signal }) => {
    if (++calls === 1) {
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    return new Response(feed, { headers: { "content-type": "application/rss+xml" } });
  } });
  const app = express();
  app.get("/api/audiobooks/editions/nietzsche-zarathustra", createAudiobookCatalogHandler(service));
  const server = app.listen(0);
  t.after(() => server.close());
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/audiobooks/editions/nietzsche-zarathustra`);
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /Retry/);
  const retried = await fetch(response.url);
  assert.equal(retried.status, 200);
  assert.equal((await retried.json()).sections.length, 81);
});

test("parser keeps publisher ordering and rejects duplicate section numbers", () => {
  let index = 0;
  const items = feed.match(/<item>[\s\S]*?<\/item>/g);
  const reordered = feed.replace(/<item>[\s\S]*?<\/item>/g, (item) => {
    const current = index++;
    return current < 2 ? items[1 - current] : item;
  });
  const result = parseLibriVoxFeed(reordered);
  assert.deepEqual(result.sections.slice(0, 2).map((section) => section.number), ["01", "00"]);
  const changed = feed.replace("<![CDATA[0]]>", "<![CDATA[2]]>");
  assert.throws(() => parseLibriVoxFeed(changed), /duplicate sections/);
  assert.throws(() => parseLibriVoxFeed("not XML"), /Invalid LibriVox RSS/);
});

test("optional reader and unknown duration are represented without inventing metadata",()=>{
  const changed=feed.replace("<!--<reader>file element=reader</reader> -->","<reader>Reader &amp; Friend</reader>").replace("<![CDATA[00:35:29]]>","");
  const result=parseLibriVoxFeed(changed);
  assert.equal(result.sections[0].reader,"Reader & Friend");
  assert.equal(result.sections[0].durationSeconds,null);
  assert.equal(result.sections[1].reader,undefined);
});
