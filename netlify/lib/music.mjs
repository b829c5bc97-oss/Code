// Songs on Reels. Two ways to add one:
//   "mix" – the song (an MP3/M4A/WAV, or the sound of another video) is mixed into the video file
//           before posting, from the second you pick. Works on Instagram, Facebook and YouTube.
//   "app" – Instagram's own music library can only be used inside the Instagram app (no app can add
//           those songs through Meta's API). Instagram is sent a reminder instead of an automatic post,
//           with the video, caption and the song + part you picked, so you add it in the app.

import { spawn } from "node:child_process";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { clean, env, HttpError } from "./util.mjs";

const require = createRequire(import.meta.url);

function ffmpegPath() {
  if (env("FFMPEG_PATH")) return env("FFMPEG_PATH");
  try {
    const p = require("ffmpeg-static");
    if (p) return p;
  } catch (_) { /* fall back to the system one */ }
  return "ffmpeg";
}

const num = (v, lo, hi, d) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};

// The song settings saved on a post (or null for no song).
export function normaliseMusic(m) {
  if (!m || !["mix", "app", "ig"].includes(m.mode)) return null;
  const out = { mode: m.mode, name: clean(m.name, 120), startSec: Math.round(num(m.startSec, 0, 3600, 0) * 10) / 10 };
  // Lengths, only so the editor can draw the song and the part used.
  if (num(m.videoSec, 0, 3600, 0)) out.videoSec = Math.round(num(m.videoSec, 0, 3600, 0) * 10) / 10;
  if (num(m.songSec, 0, 36000, 0)) out.songSec = Math.round(num(m.songSec, 0, 36000, 0) * 10) / 10;
  if (m.mode === "mix") {
    out.mediaId = clean(m.mediaId, 60);
    out.musicVol = num(m.musicVol, 0, 2, 0.7);
    out.voiceVol = num(m.voiceVol, 0, 2, 1);
    out.duck = m.duck !== false;
    out.fade = m.fade !== false;
    if (m.mixedId && m.mixedKey) {
      out.mixedId = clean(m.mixedId, 60);
      out.mixedKey = clean(m.mixedKey, 300);
    }
  } else if (m.mode === "ig") {
    // A song or sound from Instagram's own library, attached by Instagram when the Reel is created.
    out.audioId = clean(m.audioId, 60);
    out.artist = clean(m.artist, 120);
    out.kind = m.kind === "original_sound" ? "original_sound" : "music";
    if (/^https:\/\//.test(String(m.cover || ""))) out.cover = clean(m.cover, 600);
    if (num(m.durationMs, 0, 36000000, 0)) out.durationMs = Math.round(num(m.durationMs, 0, 36000000, 0));
    out.audioVol = Math.round(num(m.audioVol, 0, 100, 40));
    out.videoVol = Math.round(num(m.videoVol, 0, 100, 100));
    out.startSec = 0;
  } else {
    out.part = clean(m.part, 200);
    if (m.keepVoice) out.keepVoice = true; // when Social HQ adds the song itself: keep the video's own sound under it
  }
  return out;
}

// Identifies one exact mix, so a mix made in the editor is reused at posting time only if nothing changed.
export function mixKey(videoId, m) {
  if (!m || m.mode !== "mix") return "";
  return [videoId, m.mediaId, m.startSec, m.musicVol, m.voiceVol, m.duck ? 1 : 0, m.fade ? 1 : 0].join("|");
}

export function musicProblems(post, accountsById) {
  const m = post.music;
  if (!m) return [];
  const out = [];
  const videos = (post.media || []).filter((x) => x.kind === "video");
  if (videos.length !== 1 || post.media.length !== 1) out.push("A song can only be added to a post with exactly one video.");
  if (m.mode === "mix" && !m.mediaId) out.push("Pick the song file to mix in, or choose \"No song\".");
  if (m.mode === "ig") {
    if (!post.accountIds.some((id) => accountsById[id]?.platform === "instagram")) out.push("A song from Instagram's library needs an Instagram account in the post.");
    if (!m.audioId) out.push("Pick a song from Instagram's library, or choose \"No song\".");
    if (!["reel", "short"].includes(post.type)) out.push("Instagram only adds library songs to Reels. Choose Reel (or Short) as the kind of post.");
  }
  if (m.mode === "app") {
    if (!post.accountIds.some((id) => accountsById[id]?.platform === "instagram")) out.push("\"Add the song in the Instagram app\" needs an Instagram account in the post.");
    if (!m.name) out.push("Write which song to add in the Instagram app.");
  }
  return out;
}

function run(args, { timeoutMs = 150000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath(), args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    const t = setTimeout(() => {
      p.kill("SIGKILL");
      reject(new Error("Adding the song took too long."));
    }, timeoutMs);
    p.stderr.on("data", (d) => {
      err += d;
      if (err.length > 200000) err = err.slice(-100000);
    });
    p.on("error", (e) => {
      clearTimeout(t);
      reject(new Error(`The sound tool could not start (${e.message}).`));
    });
    p.on("close", (code) => {
      clearTimeout(t);
      resolve({ code, err });
    });
  });
}

// Length in seconds and whether the file has sound, read from ffmpeg's own report.
export async function probe(path) {
  const { err } = await run(["-hide_banner", "-i", path], { timeoutMs: 30000 });
  const d = err.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const duration = d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0;
  return { duration, hasAudio: /Stream #\d+:\d+[^\n]*Audio:/.test(err), hasVideo: /Stream #\d+:\d+[^\n]*Video:/.test(err) };
}

// The ffmpeg filter that trims the song to the chosen part, sets the volumes, fades it, lowers it
// while someone talks (ducking) and mixes it with the video's own sound.
export function buildFilter({ duration, hasAudio, musicVol, voiceVol, duck, fade }) {
  const D = Math.max(0.5, duration);
  const fades = fade ? `,afade=t=in:st=0:d=0.4,afade=t=out:st=${Math.max(0, D - 1.5).toFixed(2)}:d=1.5` : "";
  const music = `[1:a]atrim=duration=${D.toFixed(2)},asetpts=PTS-STARTPTS,aresample=48000,volume=${musicVol}${fades},apad`;
  if (!hasAudio || voiceVol <= 0) return `${music},atrim=duration=${D.toFixed(2)},alimiter=limit=0.95[a]`;
  if (duck) {
    return `${music}[m];[0:a]aresample=48000,asplit=2[v0][sc];[v0]volume=${voiceVol}[v];[m][sc]sidechaincompress=threshold=0.03:ratio=6:attack=20:release=500[md];[v][md]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95[a]`;
  }
  return `${music}[m];[0:a]aresample=48000,volume=${voiceVol}[v];[v][m]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95[a]`;
}

// Mixes the song into the video. The picture is copied as it is (no quality loss, fast);
// only the sound is rebuilt.
export async function mixSong({ video, song, startSec = 0, musicVol = 0.7, voiceVol = 1, duck = true, fade = true }) {
  const dir = await mkdtemp(join(tmpdir(), "hq-music-"));
  try {
    const vPath = join(dir, "video.mp4");
    const sPath = join(dir, "song");
    const out = join(dir, "out.mp4");
    await writeFile(vPath, video);
    await writeFile(sPath, song);
    const v = await probe(vPath);
    const s = await probe(sPath);
    if (!v.hasVideo || !v.duration) throw new HttpError(400, "The video file could not be read.");
    if (!s.hasAudio) throw new HttpError(400, "The song file has no sound in it.");
    if (s.duration && startSec >= s.duration - 0.5) throw new HttpError(400, `The song is only ${Math.floor(s.duration)} seconds long, so it can't start at ${startSec} seconds.`);
    const filter = buildFilter({ duration: v.duration, hasAudio: v.hasAudio, musicVol, voiceVol, duck, fade });
    const { code, err } = await run([
      "-hide_banner", "-y",
      "-i", vPath,
      "-ss", String(startSec), "-i", sPath,
      "-filter_complex", filter,
      "-map", "0:v:0", "-map", "[a]",
      "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
      "-t", v.duration.toFixed(2),
      "-movflags", "+faststart",
      out,
    ]);
    if (code !== 0) throw new Error(`The song could not be mixed in: ${err.trim().split("\n").slice(-2).join(" ").slice(0, 300)}`);
    const buf = await readFile(out);
    return { buf, duration: v.duration, songDuration: s.duration, hadVoice: v.hasAudio };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------- Automatic songs (an account can add an Instagram library song to every Reel) ----------

export function normaliseAutoSong(a) {
  if (!a || typeof a !== "object") return null;
  const words = String(a.words || "").split(",").map((w) => clean(w, 40).trim()).filter(Boolean).slice(0, 8);
  return { on: !!a.on, words: words.join(", ") || "christmas", replace: a.replace !== false };
}

// Picks the best-fitting song for a Reel from Instagram's library, rotating so the same song
// isn't used again soon. search(word) returns library songs for one search word.
export async function pickAutoSong({ post, auto, search, recent = [] }) {
  const words = String(auto?.words || "christmas").split(",").map((w) => w.trim()).filter(Boolean).slice(0, 8);
  const caption = `${post.caption || ""} ${Object.values(post.captions || {}).join(" ")} ${post.title || ""}`.toLowerCase();
  const capWords = [...new Set(caption.match(/[a-z]{4,}/g) || [])].filter((w) => !["comment", "link", "with", "your", "this", "that", "from", "have", "will"].includes(w));
  const pool = new Map();
  for (const w of words) {
    let items = [];
    try {
      items = await search(w);
    } catch (_) { continue; }
    items.forEach((it, rank) => {
      const c = pool.get(it.id) || { ...it, score: 0 };
      c.score += 3 + Math.max(0, 25 - rank) / 5; // found by several searches, and near the top of each
      pool.set(it.id, c);
    });
  }
  if (!pool.size) return null;
  const themeWords = words.flatMap((w) => w.toLowerCase().split(/\s+/)).filter((w) => w.length >= 3);
  // Songs often don't say "Christmas" in the name (Jingle Bells, Sleigh Ride), so a few themes bring their own words.
  const THEMES = {
    christmas: ["christmas", "xmas", "jingle", "sleigh", "santa", "snow", "winter", "carol", "bells", "noel", "merry", "holly", "deck the", "silent night", "holy night", "reindeer", "rudolph", "frosty", "navidad", "mistletoe", "december", "holiday"],
    diwali: ["diwali", "deepavali", "diya", "lights", "festival", "lakshmi"],
    holi: ["holi", "colours", "colors", "rang", "gulal"],
  };
  const joined = words.join(" ").toLowerCase();
  if (/christmas|xmas|holiday|santa|jingle|winter/.test(joined)) themeWords.push(...THEMES.christmas);
  if (/diwali|deepavali/.test(joined)) themeWords.push(...THEMES.diwali);
  if (/\bholi\b/.test(joined)) themeWords.push(...THEMES.holi);
  for (const c of pool.values()) {
    const t = `${c.title} ${c.artist}`.toLowerCase();
    if (themeWords.some((w) => t.includes(w))) c.score += 6; // the title itself is on theme
    for (const w of capWords) if (t.includes(w)) c.score += 3; // matches what the Reel is about
    if (c.durationMs && c.durationMs < 15000) c.score -= 4; // too short to carry a Reel
    const i = recent.indexOf(c.id);
    if (i !== -1) c.score -= 30 - i; // used lately: let others go first
  }
  const best = [...pool.values()].sort((a, b) => b.score - a.score)[0];
  return { mode: "ig", audioId: best.id, name: best.title, artist: best.artist, kind: best.kind || "music", cover: best.cover || "", durationMs: best.durationMs || 0, audioVol: 100, videoVol: auto?.replace === false ? 20 : 0, auto: true };
}


// ---------- Finding a named song in Instagram's library ----------
// A post can name a song ("Last Christmas – Wham!") that would otherwise have to be added by hand
// in the Instagram app. Apps get Meta's royalty-free songs plus trending sounds from other Reels,
// and famous songs usually live in the trending sounds, so both are searched for a clean match.

const plain = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[’'`]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const STOP = new Set(["the", "and", "for", "feat", "with", "from", "official", "version", "audio", "song"]);
const words = (s) => plain(s).split(" ").filter((w) => w.length >= 3 && !STOP.has(w));
const MESSY = /\b(x|vs|mashup|remix|mix|slowed|sped|speed|reverb|8d|nightcore|karaoke|bass|boosted|edit|cover|loop|lofi|phonk|trap|drill|funk|bootleg|parody)\b/;

export function songNames(name, part = "") {
  const out = [];
  const add = (n) => {
    n = String(n || "").trim().replace(/^[“”"'‘’]+|[“”"'‘’]+$/g, "").trim();
    if (n && /[a-z]/i.test(n) && !out.some((o) => plain(o) === plain(n))) out.push(n);
  };
  add(name);
  const p = String(part || "");
  for (const m of p.matchAll(/['‘“"]([^'’”"]{3,80}[–-][^'’”"]{2,60})['’”"]/g)) add(m[1]);
  for (const m of p.matchAll(/backup:\s*([^.;()]{3,80}?[–-][^.;()]{2,60})/gi)) add(m[1]);
  return out.slice(0, 4);
}

function splitName(n) {
  const [t, ...rest] = String(n).split(/\s+[–—-]\s+/);
  const title = t.replace(/\([^)]*\)|\[[^\]]*\]/g, " ").trim();
  return { title, artist: rest.join(" ").trim(), instrumental: /instrumental/i.test(n) };
}

function scoreCandidate(c, want, rank, loose = false) {
  const t = plain(c.title);
  const all = `${t} ${plain(c.artist)}`;
  const tw = words(want.title);
  if (!tw.length) return -1;
  const hit = tw.filter((w) => t.includes(w)).length / tw.length;
  if (hit < 0.8) return -1;
  const aw = words(want.artist).sort((a, b) => b.length - a.length);
  const artistHit = aw.length ? all.includes(aw[0]) : true;
  if (!artistHit && !loose) return -1;
  const wanted = plain(`${want.title} ${want.artist}`);
  // Another version of the same song (a cover, piano or instrumental) is fine when the original isn't there.
  const messy = (t.match(MESSY) || []).find((w) => !wanted.includes(w) && !(loose && w === "cover"));
  if (messy) return -1;
  const sec = (c.durationMs || 0) / 1000;
  if (sec && sec < 12) return -1;
  let s = 10 * hit + (sec ? Math.min(sec, 60) / 6 : 2) + Math.max(0, 10 - rank) / 2;
  if (c.kind === "music" && plain(c.artist).includes(aw[0] || "\u0000")) s += 8; // the official track in the library
  if (/instrumental/.test(t)) s += want.instrumental ? 6 : -3;
  // Fewer extra words in the title = a cleaner upload of the song.
  const extra = words(c.title).filter((w) => !wanted.includes(w)).length;
  s -= Math.min(extra, 6);
  return s;
}

// search(type, query) → items. Returns an "ig" music setting for the best clean match, or null.
// First the song as named (and any backups named in the part); then any clean version of the main song.
export async function findNamedSong({ name, part = "", search: rawSearch, songVol = 100, videoVol = 0 }) {
  const seen = new Map();
  const search = async (type, q) => {
    const k = `${type}|${plain(q)}`;
    if (!seen.has(k)) seen.set(k, Promise.resolve().then(() => rawSearch(type, q)).catch(() => []));
    return seen.get(k);
  };
  const found = await findIn(songNames(name, part), search, false, songVol, videoVol);
  if (found) return found;
  return findIn(songNames(name).slice(0, 1), search, true, songVol, videoVol);
}

async function findIn(names, search, loose, songVol, videoVol) {
  for (const n of names) {
    const want = splitName(n);
    if (!want.title) continue;
    const queries = loose
      ? [["original_sound", want.title], ["music", want.title], ["original_sound", `${want.title} piano`]]
      : [
          ["music", `${want.title} ${want.artist}`.trim()],
          ["original_sound", `${want.title} ${want.artist}`.trim()],
          ...(want.artist ? [["original_sound", want.title]] : []),
        ];
    let best = null;
    for (const [type, q] of queries) {
      let items = [];
      try {
        items = (await search(type, q)) || [];
      } catch (_) { continue; }
      items.forEach((it, i) => {
        const s = scoreCandidate({ ...it, kind: it.kind || type }, want, i, loose);
        if (s > 0 && (!best || s > best.score)) best = { ...it, kind: it.kind || type, score: s };
      });
      if (best && best.kind === "music" && !loose) break; // the official library track: no need to look further
    }
    if (best) {
      return { mode: "ig", audioId: best.id, name: best.title, artist: best.artist, kind: best.kind, cover: best.cover || "", durationMs: best.durationMs || 0, audioVol: songVol, videoVol, asked: n, otherVersion: loose };
    }
  }
  return null;
}
