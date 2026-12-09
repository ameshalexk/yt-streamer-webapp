import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

test("yt-dlp search resolves a unique creator from metadata and opens only its fixed YouTube uploads URL", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "yt-search-fixture-"));
  const executable = path.join(root, "yt-dlp");
  const channel = "UC" + "a".repeat(22);
  const collision = "UC" + "b".repeat(22);
  const prior = process.env.YTDLP_PATH;
  process.env.YTDLP_PATH = executable;
  try {
    await fs.writeFile(executable, `#!${process.execPath}
const target = process.argv.at(-1);
const channel = ${JSON.stringify(channel)};
const collision = ${JSON.stringify(collision)};
const unrelated = {id:"offtopic001", title:"River Studio newest", channel:"Fan Channel", channel_id:collision};
const creator = {id:"earlier0001", title:"Earlier episode", channel:"River Studio", uploader_id:"@riverfilms", channel_id:channel};
const targets = {
  "ytsearch20:River Films": [unrelated, creator],
  "ytsearch20:River Studio": [creator, {...creator, id:"duplicate01", channel_id:collision}],
  "ytsearch20:Fan Channel": [{...unrelated, channel_id:"https://example.test/not-a-channel"}],
  "ytsearch5:historia del cine": [{...creator, upload_date:"20250615"}],
  ["https://www.youtube.com/channel/" + channel + "/videos"]: [
    {id:"newer000001", title:"Newest on this channel"},
    {id:"earlier0001", title:"Another episode", upload_date:"20250615"},
    {...unrelated, title:"Ineligible foreign upload"},
    {id:"invalid", title:"Wrong result type"}
  ]
};
if (!Object.hasOwn(targets, target)) process.exit(1);
process.stdout.write(JSON.stringify({entries:targets[target]}));
`, { mode: 0o755 });

    const {searchVideos} = await import("../src/lib/ytdlp.js");
    const newest = await searchVideos("River Films", {limit:8,sort:"newest"});
    assert.equal(newest.newestFirst, true);
    assert.deepEqual(newest.items.map(item => item.id), ["newer000001", "earlier0001"]);
    assert.equal(newest.items[0].channelTitle, "River Studio");
    assert.equal(newest.items[0].channelHandle, "@riverfilms");
    assert.equal(newest.items[1].publishedAt, "2025-06-15");

    for (const query of ["River Studio", "Fan Channel"]) {
      const unresolved = await searchVideos(query, {sort:"newest"});
      assert.equal(unresolved.newestFirst, undefined, query);
      assert.ok(unresolved.items.length, query);
    }
    const regular = await searchVideos("historia del cine", {limit:5});
    assert.equal(regular.items[0].publishedAt, "2025-06-15");
  } finally {
    if (prior === undefined) delete process.env.YTDLP_PATH;
    else process.env.YTDLP_PATH = prior;
    await fs.rm(root, {recursive:true,force:true});
  }
});
