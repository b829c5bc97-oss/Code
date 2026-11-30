// Songs from Instagram's own library: searching it, and Instagram adding the song when the Reel is created.
// Run: HQ_LOCAL=1 MASTER_KEY=local-test-master-key-123 node test/ig-music.mjs

import assert from "node:assert/strict";
import { upsertConnected, getAccount } from "../netlify/lib/accounts.mjs";
import { createPost, getPost } from "../netlify/lib/posts.mjs";
import { publishPost } from "../netlify/lib/jobs.mjs";
import { saveBuffer } from "../netlify/lib/media.mjs";
import { normaliseMusic, musicProblems } from "../netlify/lib/music.mjs";
import * as instagram from "../netlify/lib/platforms/instagram.mjs";

// --- settings ---
const n = normaliseMusic({ mode: "ig", audioId: "17900", name: "Late Night Drive", artist: "Lofi Co", cover: "javascript:alert(1)", audioVol: 140 });
assert.deepEqual([n.audioId, n.audioVol, n.videoVol, n.cover, n.kind], ["17900", 100, 100, undefined, "music"]);
assert.equal(normaliseMusic({ mode: "ig", audioId: "1" }).audioVol, 40, "song a bit quieter than the video by default");
const byId = { ig: { platform: "instagram" }, fb: { platform: "facebook" } };
const one = [{ id: "v", kind: "video" }];
assert.match(musicProblems({ type: "reel", music: normaliseMusic({ mode: "ig", audioId: "1" }), media: one, accountIds: ["fb"] }, byId).join(" "), /needs an Instagram account/);
assert.match(musicProblems({ type: "post", music: normaliseMusic({ mode: "ig", audioId: "1" }), media: one, accountIds: ["ig"] }, byId).join(" "), /Reels/);
assert.match(musicProblems({ type: "reel", music: normaliseMusic({ mode: "ig" }), media: one, accountIds: ["ig"] }, byId).join(" "), /Pick a song/);
assert.deepEqual(musicProblems({ type: "reel", music: normaliseMusic({ mode: "ig", audioId: "1" }), media: one, accountIds: ["ig"] }, byId), []);
console.log("✓ Instagram library song settings are cleaned and checked");

// --- Instagram API calls ---
await upsertConnected({ platform: "instagram", kind: "ig_business", remoteId: "900", name: "Coinwise", handle: "@coinwise", token: "T" });
const account = await getAccount("instagram-900");
const settings = { general: { graphVersion: "v25.0" } };
let sent = [];
function mockMeta({ refuseSong = false } = {}) {
  sent = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const body = typeof init.body === "string" ? Object.fromEntries(new URLSearchParams(init.body)) : {};
    sent.push({ url: u, method: init.method || "GET", body });
    const j = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
    if (u.includes("/ig_audio?")) {
      return j({ audio: [
        { audio_id: "111", title: "Late Night Drive", display_artist: "Lofi Co", duration_in_ms: 95000, cover_artwork_thumbnail_uri: "https://cdn.test/a.jpg", download_url: "https://cdn.test/a.m4a" },
        { audio_id: "222", title: "Original audio", ig_username: "dancer", duration_in_ms: 15000, profile_picture_url: "https://cdn.test/p.jpg" },
      ], paging: { cursors: { after: "NEXT" }, next: "https://graph.test/next" } });
    }
    if (u.endsWith("/media") && init.method === "POST") {
      if (refuseSong && body.audio_configuration) return j({ error: { message: "This audio isn't available in your region", code: 100 } }, 400);
      return j({ id: "c1" });
    }
    if (u.includes("/c1?") && u.includes("fields=status_code")) return j({ status_code: "FINISHED" });
    if (u.endsWith("/media_publish")) return j({ id: "m1" });
    if (u.includes("fields=permalink")) return j({ permalink: "https://instagram.com/reel/1" });
    return j({});
  };
}

mockMeta();
const found = await instagram.searchAudio({ settings, account, type: "music", q: "lofi" });
assert.equal(found.items.length, 2);
assert.deepEqual(found.items[0], { id: "111", title: "Late Night Drive", artist: "Lofi Co", kind: "music", durationMs: 95000, cover: "https://cdn.test/a.jpg", preview: "https://cdn.test/a.m4a", link: "" });
assert.equal(found.items[1].artist, "@dancer");
assert.equal(found.next, "NEXT");
const q = new URL(sent[0].url).searchParams;
assert.deepEqual([q.get("audio_type"), q.get("user_id"), q.get("search_query")], ["music", "900", "lofi"]);
console.log("✓ searching Instagram's library returns songs with names, artists, covers and previews");

const post = { type: "reel", caption: "DEBT", media: [{ id: "v1", kind: "video" }], music: normaliseMusic({ mode: "ig", audioId: "111", name: "Late Night Drive", audioVol: 30, videoVol: 90 }) };
const ctx = { publicUrl: (id) => `https://hq.test/m/${id}.jpg`, bytes: async () => Buffer.alloc(10), videoUrl: async (id) => `https://files.test/tmp/${id}.mp4?token=x` };
mockMeta();
const res = await instagram.publish({ settings, account, post, ctx });
assert.equal(res.url, "https://instagram.com/reel/1");
const create = sent.find((x) => x.url.endsWith("/media") && x.method === "POST");
assert.equal(create.body.video_url, "https://files.test/tmp/v1.mp4?token=x");
assert.equal(create.body.media_type, "REELS");
assert.deepEqual(JSON.parse(create.body.audio_configuration), { audio_id: "111", audio_volume: 30, video_volume: 90 });
assert.ok(!sent.some((x) => x.url.includes("rupload")), "no file upload: Instagram fetches the video by link");
console.log("✓ the Reel is created with the chosen song and volumes");

mockMeta({ refuseSong: true });
await assert.rejects(instagram.publish({ settings, account, post, ctx }), /didn't accept the song "Late Night Drive".*region/);
console.log("✓ if Instagram refuses the song, the error says so (nothing is posted without it)");

// --- whole post: Instagram gets the song, Facebook gets the plain video ---
await upsertConnected({ platform: "facebook", kind: "page", remoteId: "901", name: "Coinwise FB", token: "T" });
const v = await saveBuffer({ name: "reel.mp4", mime: "video/mp4", buf: Buffer.from("VIDEO") });
const seen = [];
const fake = (platform) => ({
  ensureToken: async ({ account }) => ({ account, changed: false }),
  publish: async ({ post, ctx }) => {
    seen.push({ platform, music: post.music?.audioId || null, bytes: String(await ctx.bytes(post.media[0].id)) });
    return { remoteId: "r", url: `https://${platform}.test/1` };
  },
});
let p = await createPost({ accountIds: ["instagram-900", "facebook-901"], type: "reel", caption: "x", media: [{ id: v.id, kind: "video", name: "reel.mp4", mime: "video/mp4" }], music: { mode: "ig", audioId: "111", name: "Late Night Drive" }, scheduledAt: new Date(Date.now() - 60000).toISOString() });
await publishPost(p.id, "https://hq.test", { platformsOverride: { instagram: fake("instagram"), facebook: fake("facebook") }, mix: async () => { throw new Error("must not mix"); } });
p = await getPost(p.id);
assert.deepEqual(seen.map((x) => [x.platform, x.music, x.bytes]), [["instagram", "111", "VIDEO"], ["facebook", "111", "VIDEO"]]);
assert.equal(p.status, "done");
console.log("✓ a post with an Instagram library song goes out everywhere, with no file mixing");

// --- automatic songs for an account (DeskCrew) ---
const { pickAutoSong, normaliseAutoSong } = await import("../netlify/lib/music.mjs");
const { updateAccount } = await import("../netlify/lib/accounts.mjs");
assert.deepEqual(normaliseAutoSong({ on: 1, words: " christmas ,  jingle bells,," }), { on: true, words: "christmas, jingle bells", replace: true });
const library = {
  christmas: [{ id: "a1", title: "Happy Days", artist: "X", durationMs: 140000 }, { id: "a2", title: "Jingle Bells Swing", artist: "Giulio", durationMs: 155000 }, { id: "a3", title: "Sleigh Ride", artist: "Sam", durationMs: 176000 }],
  "sleigh ride": [{ id: "a3", title: "Sleigh Ride", artist: "Sam", durationMs: 176000 }, { id: "a4", title: "Winter's Spell", artist: "GG", durationMs: 9000 }],
};
const search = async (w) => library[w] || [];
let s1 = await pickAutoSong({ post: { caption: "Santa's sleigh is on your Mac" }, auto: { words: "christmas, sleigh ride" }, search });
assert.equal(s1.audioId, "a3", "on theme, found twice, and matches the caption");
assert.deepEqual([s1.audioVol, s1.videoVol, s1.auto], [100, 0, true], "song replaces the video's sound");
let s2 = await pickAutoSong({ post: { caption: "Santa's sleigh is on your Mac" }, auto: { words: "christmas, sleigh ride" }, search, recent: ["a3"] });
assert.notEqual(s2.audioId, "a3", "a song used lately waits its turn");
assert.equal((await pickAutoSong({ post: {}, auto: { words: "christmas", replace: false }, search })).videoVol, 20);
console.log("✓ automatic songs pick the best-fitting Christmas song and rotate");

await upsertConnected({ platform: "instagram", kind: "ig_business", remoteId: "950", name: "DeskCrew", handle: "@deskcrew_", token: "T" });
await updateAccount("instagram-950", { defaults: { autoSong: { on: true, words: "christmas, sleigh ride" } } });
const used = [];
let refuse = false;
const igFake = {
  ensureToken: async ({ account }) => ({ account, changed: false }),
  searchAudio: async ({ q }) => ({ items: library[q] || [] }),
  publish: async ({ post }) => {
    if (refuse && post.music) throw new Error(`Instagram didn't accept the song "${post.music.name}": not available`);
    used.push(post.music ? `${post.music.audioId}@${post.music.videoVol}` : "none");
    return { remoteId: "r", url: "https://instagram.test/1" };
  },
};
const past = () => new Date(Date.now() - 60000).toISOString();
async function deskPost(extra = {}) {
  const vid = await saveBuffer({ name: "r.mp4", mime: "video/mp4", buf: Buffer.from("V") });
  const p = await createPost({ accountIds: ["instagram-950"], type: "reel", caption: "The sleigh arrives tonight", media: [{ id: vid.id, kind: "video", name: "r.mp4", mime: "video/mp4" }], scheduledAt: past(), ...extra });
  await publishPost(p.id, "https://hq.test", { platformsOverride: { instagram: igFake } });
  return getPost(p.id);
}
let d1 = await deskPost();
let d2 = await deskPost();
assert.deepEqual(used, ["a3@0", "a2@0"], "each Reel gets a song, the next one a different song");
assert.match(d1.targets["instagram-950"].note, /Song picked automatically: Sleigh Ride – Sam/);
await deskPost({ music: { mode: "ig", audioId: "mine", name: "My pick" } });
assert.equal(used[2], "mine@100", "a song picked by hand is kept");
refuse = true;
const d4 = await deskPost();
assert.equal(used[3], "none");
assert.equal(d4.targets["instagram-950"].status, "posted");
assert.match(d4.targets["instagram-950"].note, /Posted without a song/);
console.log("✓ DeskCrew Reels get a song by themselves; a hand-picked song wins; a refused song never blocks the post");

// --- a named song ("add it in Instagram") is found and added automatically ---
const { findNamedSong, songNames } = await import("../netlify/lib/music.mjs");
assert.deepEqual(songNames("Christmas Market – Eoneun", "from the beginning (0:00). Backup: November – Past Day"), ["Christmas Market – Eoneun", "November – Past Day"]);
assert.deepEqual(songNames("Last Christmas (Instrumental) – Wham!", "if only the normal 'Last Christmas – Wham!' is listed, use that."), ["Last Christmas (Instrumental) – Wham!", "Last Christmas – Wham!"]);
const lib2 = {
  "music|last christmas wham": [{ id: "m1", title: "Christmastime In The City", artist: "Neko Fuzz", durationMs: 120000 }],
  "original_sound|last christmas wham": [
    { id: "o1", title: "LAST CHRISTMAS X GIMME THE LIGHT - NANCY JAY", artist: "@iamnancyjay", durationMs: 40000 },
    { id: "o2", title: "last Christmas wham", artist: "@legend_bgm", durationMs: 35806 },
    { id: "o3", title: "Last Christmas vs My Type Mashup", artist: "@showmusik", durationMs: 30000 },
  ],
  "original_sound|its beginning to look a lot like christmas": [
    { id: "k1", title: "박도준 - It's Beginning To Look A Lot Like Christmas", artist: "@songielove", durationMs: 50000 },
    { id: "k2", title: "It’s Beginning to Look a Lot like Christmas", artist: "@nikkinaghaviviolin", durationMs: 45000 },
  ],
  "original_sound|november past day": [{ id: "n1", title: "November - Past Day", artist: "@pastday", durationMs: 60000 }],
};
const search2 = async (type, q) => lib2[`${type}|${q.toLowerCase().replace(/[’'!]/g, "").replace(/[^a-z0-9]+/g, " ").trim()}`] || [];
const nw = await findNamedSong({ name: "Last Christmas (Instrumental) – Wham!", search: search2 });
assert.equal(nw.audioId, "o2", "the clean Wham! upload, not a mashup or a different song");
assert.deepEqual([nw.kind, nw.audioVol, nw.videoVol, nw.otherVersion], ["original_sound", 100, 0, false]);
const nb = await findNamedSong({ name: "Christmas Market – Eoneun", part: "Backup: November – Past Day", search: search2 });
assert.equal(nb.audioId, "n1", "the backup song is used when the first isn't there");
const nv = await findNamedSong({ name: "It's Beginning to Look a Lot like Christmas – Michael Bublé", search: search2 });
assert.equal(nv.otherVersion, true, "another clean version of the same song when Bublé's isn't there");
assert.ok(["k1", "k2"].includes(nv.audioId));
assert.equal(await findNamedSong({ name: "Kesariya – Arijit Singh", search: search2 }), null);
console.log("✓ a named song is found in Instagram's songs or trending sounds, with backups and other clean versions");

const posted2 = [];
let refuseSong = false;
const igApp = {
  ensureToken: async ({ account }) => ({ account, changed: false }),
  searchAudio: async ({ type, q }) => ({ items: await search2(type, q) }),
  publish: async ({ post }) => {
    if (refuseSong && post.music) throw new Error(`Instagram didn't accept the song "${post.music.name}": not available`);
    posted2.push(post.music ? `${post.music.audioId}@${post.music.videoVol}` : "none");
    return { remoteId: "r2", url: "https://instagram.test/2" };
  },
};
async function appPost(name, part = "", extra = {}) {
  const vid = await saveBuffer({ name: "d.mp4", mime: "video/mp4", buf: Buffer.from("V") });
  const p = await createPost({ accountIds: ["instagram-950"], type: "reel", caption: "Dear Santa", media: [{ id: vid.id, kind: "video", name: "d.mp4", mime: "video/mp4" }], music: { mode: "app", name, part, ...extra }, scheduledAt: past() });
  await publishPost(p.id, "https://hq.test", { platformsOverride: { instagram: igApp } });
  return (await getPost(p.id)).targets["instagram-950"];
}
await updateAccount("instagram-950", { defaults: { autoSong: { on: false } } });
let t1 = await appPost("Last Christmas – Wham!");
assert.equal(t1.status, "posted");
assert.match(t1.note, /Song added automatically: last Christmas wham \(trending sound from @legend_bgm\)/);
assert.equal(posted2.at(-1), "o2@0", "the song replaces the video's sound");
let t2 = await appPost("Last Christmas – Wham!", "", { keepVoice: true });
assert.equal(posted2.at(-1), "o2@100", "or keeps it, when asked");
let t3 = await appPost("Kesariya – Arijit Singh");
assert.equal(t3.status, "reminder", "not in the library: a reminder, nothing posted");
assert.match(t3.note, /isn't in Instagram's library for apps/);
refuseSong = true;
let t4 = await appPost("Last Christmas – Wham!");
assert.equal(t4.status, "reminder", "Instagram refused the song: a reminder, never a Reel without its song");
assert.match(t4.note, /didn't post it with/);
assert.equal(posted2.length, 2);
console.log("✓ \"add it in Instagram\" Reels now post by themselves with the named song; a reminder only if it can't be found");

// --- a Reel waiting for its song can be sent automatically again (retry / reschedule) ---
const { prepareNow, updatePost } = await import("../netlify/lib/posts.mjs");
refuseSong = true;
const vid9 = await saveBuffer({ name: "s.mp4", mime: "video/mp4", buf: Buffer.from("V") });
const r9 = await createPost({ accountIds: ["instagram-950"], type: "reel", caption: "Oddly satisfying", media: [{ id: vid9.id, kind: "video", name: "s.mp4", mime: "video/mp4" }], music: { mode: "app", name: "Last Christmas – Wham!" }, scheduledAt: past() });
await publishPost(r9.id, "https://hq.test", { platformsOverride: { instagram: igApp } });
assert.equal((await getPost(r9.id)).targets["instagram-950"].status, "reminder");
refuseSong = false;
await prepareNow(r9.id, { retry: true });
await publishPost(r9.id, "https://hq.test", { platformsOverride: { instagram: igApp } });
const r9b = await getPost(r9.id);
assert.equal(r9b.targets["instagram-950"].status, "posted", "\"Post it for me with the song\" posts it");
assert.match(r9b.targets["instagram-950"].note, /Song added automatically/);
refuseSong = true;
const r10 = await createPost({ accountIds: ["instagram-950"], type: "reel", caption: "Later", media: [{ id: vid9.id, kind: "video", name: "s.mp4", mime: "video/mp4" }], music: { mode: "app", name: "Last Christmas – Wham!" }, scheduledAt: past() });
await publishPost(r10.id, "https://hq.test", { platformsOverride: { instagram: igApp } });
const later = new Date(Date.now() + 3600e3).toISOString();
const r10b = await updatePost(r10.id, { scheduledAt: later });
assert.deepEqual([r10b.status, r10b.targets["instagram-950"].status], ["scheduled", "pending"], "a song reminder can be put back on the schedule");
console.log("✓ a Reel waiting for its song can be posted with it later or put back on the schedule");
