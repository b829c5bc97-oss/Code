// What Claude can do in Social HQ. Each tool is a thin layer over the same code the
// website uses, so Claude follows the same checks (photo rules, approvals, timings).

import { listAccounts, publicAccount } from "./accounts.mjs";
import { listPosts, getPost, createPost, updatePost, deletePost } from "./posts.mjs";
import { plan, suggestions, insightsList, insightsDetail } from "./views.mjs";
import { initUpload, putPart, completeUpload, CHUNK_SIZE } from "./media.mjs";
import { getSettings } from "./settings.mjs";
import { HttpError, istDateKey, istToDate, istParts, addDaysKey, clean } from "./util.mjs";
import { logEvent } from "./audit.mjs";
import { countVotes, getLatestMediaId } from "./votes.mjs";
import { timingOf } from "./posts.mjs";
import { listInbox, addToInbox, importFromLink, mediaForIds, doorKey, removeFromInbox } from "./door.mjs";
import { OUT_TOOLS, callOutTool } from "./outreach/mcp.mjs";

const MAX_IMPORT = 80 * 1024 * 1024;

// "2026-11-24 19:30" (India time) or a full ISO time with offset.
export function parseWhen(s) {
  if (s === undefined || s === null || s === "") return null;
  const str = String(s).trim();
  const m = str.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})$/);
  const d = m ? istToDate(m[1], `${m[2].padStart(2, "0")}:${m[3]}`) : new Date(str);
  if (isNaN(d.getTime())) throw new HttpError(400, `“${str}” is not a date and time I understand. Use YYYY-MM-DD HH:mm in India time.`);
  return d.toISOString();
}

function ist(iso) {
  if (!iso) return null;
  const p = istParts(iso);
  const days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  return `${istDateKey(iso)} ${String(p.h).padStart(2, "0")}:${String(p.min).padStart(2, "0")} IST (${days[p.dow]})`;
}

function postView(p, byId) {
  const t = timingOf(p);
  const status = t.overdueMin > 0 ? "overdue_not_posted" : p.status;
  return {
    id: p.id,
    status,
    when: ist(p.scheduledAt),
    warning: t.overdueMin > 0 ? `NOT POSTED YET: its time passed ${t.overdueMin} minutes ago and nothing went out. Do not tell Pratham it is live.` : undefined,
    went_out_late: t.lateMin > 10 ? `Went out ${t.lateMin} minutes after its planned time (at ${ist(t.wentOutAt)}).` : undefined,
    type: p.type,
    accounts: p.accountIds.map((id) => ({ id, name: byId[id]?.name || id, platform: byId[id]?.platform || "removed", status: p.targets?.[id]?.status || "pending", posted_at: p.targets?.[id]?.status === "posted" && p.targets[id].at ? ist(p.targets[id].at) : undefined, url: p.targets?.[id]?.url || undefined, error: p.targets?.[id]?.error || undefined, note: p.targets?.[id]?.note || p.targets?.[id]?.reason || undefined })),
    caption: (p.caption || "").slice(0, 400),
    captions: Object.keys(p.captions || {}).length ? p.captions : undefined,
    title: p.title || undefined,
    media: (p.media || []).map((m) => ({ id: m.id, kind: m.kind, name: m.name })),
    music: p.music ? (p.music.mode === "ig" ? `Instagram library song: ${p.music.name || p.music.audioId}${p.music.artist ? ` – ${p.music.artist}` : ""} (song ${p.music.audioVol}%, video ${p.music.videoVol}%)` : p.music.mode === "app" ? `Named song: ${p.music.name}${p.music.part ? ` (${p.music.part})` : ""}. Social HQ finds it in Instagram's library and adds it automatically when posting; a reminder to add it by hand only if no version exists.` : `Song mixed into the video${p.music.name ? `: ${p.music.name}` : ""}, from ${p.music.startSec}s`) : undefined,
    needsYourOk: p.status === "needs_ok" || undefined,
    note: p.note || undefined,
  };
}

async function importMedia(url) {
  let u;
  try {
    u = new URL(url);
  } catch (_) {
    throw new HttpError(400, `Not a web address: ${url}`);
  }
  if (u.protocol !== "https:") throw new HttpError(400, "Media links must start with https://");
  const res = await fetch(u, { redirect: "follow" });
  if (!res.ok) throw new HttpError(400, `Could not download ${u.hostname}${u.pathname}: HTTP ${res.status}`);
  const mime = (res.headers.get("content-type") || "").split(";")[0].trim();
  if (!/^(image|video)\//.test(mime)) throw new HttpError(400, `That link is not a photo or video (it is ${mime || "unknown"}).`);
  const len = Number(res.headers.get("content-length") || 0);
  if (len > MAX_IMPORT) throw new HttpError(400, "That file is over 80 MB. Upload it on the Social HQ website instead.");
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_IMPORT) throw new HttpError(400, "That file is over 80 MB. Upload it on the Social HQ website instead.");
  const name = decodeURIComponent(u.pathname.split("/").pop() || "file").slice(0, 120);
  const up = await initUpload({ name, size: buf.length, mime });
  for (let i = 0; i < up.chunks; i++) await putPart(up.id, i, buf.subarray(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE));
  const done = await completeUpload(up.id);
  return { ...done, warn: done.kind === "image" && mime !== "image/jpeg" ? `${name} is ${mime}; Instagram only takes JPEG photos.` : "" };
}

function captionsArg(c) {
  if (!c || typeof c !== "object") return undefined;
  const out = {};
  for (const [k, v] of Object.entries(c)) if (typeof v === "string") out[k] = v;
  return out;
}

const ACCOUNT_IDS = { type: "array", items: { type: "string" }, description: "Account ids from list_accounts." };
const POST_FIELDS = {
  account_ids: ACCOUNT_IDS,
  type: { type: "string", enum: ["post", "reel", "carousel", "story", "short", "pin", "text"], description: "post = one photo (or text on Facebook/LinkedIn); reel = one vertical video; carousel = 2-10 photos/videos; story = one photo/video for 24h; short = YouTube Short + Reels; pin = Pinterest." },
  caption: { type: "string", description: "Main caption, used for every platform unless captions has its own text." },
  captions: { type: "object", description: "Optional different text per platform, e.g. {\"linkedin\": \"...\", \"instagram\": \"...\"}.", additionalProperties: { type: "string" } },
  title: { type: "string", description: "YouTube title (needed for YouTube)." },
  link: { type: "string", description: "Link for Pinterest pins or Facebook link posts." },
  first_comment: { type: "string", description: "Posted as the first comment (Instagram, Facebook)." },
  ai_label: { type: "boolean", description: "Add the AI label (Instagram 'AI info', YouTube synthetic media). Use for realistic AI voices/video. Accounts can also have it always on." },
  trial: { type: "string", enum: ["", "manual", "auto", "off"], description: "Instagram Trial Reel: manual = non-followers first, decide later; auto = share to followers if it performs; off = normal Reel even if the account defaults to trials." },
  cover_at_sec: { type: "number", description: "Use the video frame at this many seconds as the Reel/YouTube cover." },
  cover_media_id: { type: "string", description: "Media id of an uploaded photo to use as the cover." },
  also_story: { type: "boolean", description: "Also share the same photo/video (first one of a carousel) to the Instagram and Facebook Page Story." },
  media_urls: { type: "array", items: { type: "string" }, description: "Links to photos/videos to attach, in order: any public https link (raw.githubusercontent.com links work), Google Drive share links ('Anyone with the link') or Dropbox links. Up to 500 MB each. Instagram photos must be JPEG. To send a file from your workspace, call inbox_files and follow its how_to_send_from_a_script steps (upload straight into the Social HQ Inbox, then use the media id); a file on Pratham's Mac: stage it into the workspace first. Pratham allowed Social HQ's address in Claude's settings on 6 Dec 2026, so chats started after that can reach it. If the address still answers 403 (blocked), pass a link instead: push the file to a public GitHub repo and use its raw.githubusercontent.com link, or Google Drive with 'Anyone with the link' sharing." },
  media_ids: { type: "array", items: { type: "string" }, description: "Ids of files already in Social HQ — from inbox_files (files sent through the private upload door), import_link, or get_post." },
  when: { type: "string", description: "When to post: \"YYYY-MM-DD HH:mm\" in India time (IST). Leave empty to save as a draft. Use best_times to pick a good slot." },
  note: { type: "string", description: "Private note shown in Social HQ." },
  music: {
    type: "object",
    description: "A song for a one-video post. mode \"instagram\" = a song or trending sound from Instagram's own library (find it with search_instagram_songs; famous songs are under type original_sound), added by Instagram to the Reel automatically at posting, so nobody has to add it by hand; set type \"original_sound\" for a trending sound; music_volume/voice_volume 0–1 set the song and the video's own sound (default 0.4 and 1); Instagram picks where the song starts, and other platforms in the post get the video without it. mode \"mix\" mixes a song file into the video before posting (works on Instagram, Facebook and YouTube) from start_sec; give song_url (MP3/M4A/WAV or a video link, Google Drive/Dropbox ok) or song_media_id. Only use songs Pratham may use (royalty-free or his own): popular film/pop songs mixed into the file can get the reel muted or blocked. mode \"app\" = name any song (\"Title – Artist\"; put backups in part, e.g. \"Backup: November – Past Day\"): at posting time Social HQ finds it in Instagram's library itself (songs and trending sounds, then another clean version of the same song such as a cover or piano version) and posts the Reel with it automatically, with the song replacing the video's sound unless voice_volume > 0. Instagram picks which part plays (apps can't choose the start). Only if no version is found does Pratham get a reminder to add it in the Instagram app. Other platforms in the post go out without the song. mode \"none\" removes the song.",
    properties: {
      mode: { type: "string", enum: ["instagram", "mix", "app", "none"] },
      audio_id: { type: "string", description: "instagram mode: audio id from search_instagram_songs." },
      type: { type: "string", enum: ["music", "original_sound"], description: "instagram mode: music (library song) or original_sound (trending sound), the same type you searched." },
      song_url: { type: "string", description: "mix: link to the song file." },
      song_media_id: { type: "string", description: "mix: id of a song already in Social HQ (from inbox_files or import_link)." },
      name: { type: "string", description: "Song name (needed for app mode), as 'Title – Artist', e.g. 'Last Christmas – Wham!'." },
      start_sec: { type: "number", description: "Second of the song to start from (the part to use)." },
      part: { type: "string", description: "app mode: backups as 'Backup: Title – Artist', and the part to pick if it has to be added by hand, e.g. 'from 0:45 (chorus)'." },
      music_volume: { type: "number", description: "Song loudness. mix: 0–2 (default 0.7). instagram: 0–1 (default 0.4; 1 when the song should replace the video's sound)." },
      voice_volume: { type: "number", description: "The video's own sound. mix: 0–2 (default 1). instagram: 0–1 (default 1). 0 = song only." },
      duck: { type: "boolean", description: "mix: lower the song while someone talks (default true)." },
      fade: { type: "boolean", description: "mix: fade the song in and out (default true)." },
    },
  },
};

async function buildMusic(m) {
  if (m === undefined) return undefined;
  if (!m || m.mode === "none") return null;
  if (m.mode === "instagram") {
    const pct = (v, d) => (v === undefined || v === null ? d : Math.round(Math.min(1, Math.max(0, Number(v))) * 100));
    return { mode: "ig", audioId: clean(m.audio_id, 60), name: m.name, kind: m.type === "original_sound" ? "original_sound" : "music", audioVol: pct(m.music_volume, 40), videoVol: pct(m.voice_volume, 100) };
  }
  let mediaId = clean(m.song_media_id, 60);
  if (m.mode === "mix" && !mediaId && m.song_url) mediaId = (await importFromLink(String(m.song_url))).id;
  return { mode: m.mode, mediaId, name: m.name, startSec: m.start_sec, part: m.part, musicVol: m.music_volume, voiceVol: m.voice_volume, duck: m.duck, fade: m.fade, keepVoice: m.mode === "app" && Number(m.voice_volume) > 0 };
}

export const TOOLS = [
  {
    name: "list_accounts",
    description: "List every connected social account in Social HQ (Instagram, Facebook Pages, LinkedIn, YouTube, Pinterest, and reminder-only Facebook profiles) with ids, brands and login status.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "week_plan",
    description: "The posting plan for one week (Monday to Sunday, India time): what is scheduled each day, the perfect posting time per day, accounts behind their weekly target, and drafts.",
    inputSchema: { type: "object", properties: { date: { type: "string", description: "Any date in the week, YYYY-MM-DD. Default: this week." }, brand: { type: "string", description: "Only this brand, e.g. LIFTLINE." } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: "list_posts",
    description: "Posts between two dates (India time), with status per account and links once posted.",
    inputSchema: { type: "object", properties: { from: { type: "string", description: "YYYY-MM-DD" }, to: { type: "string", description: "YYYY-MM-DD (max 62 days after from)" }, include_drafts: { type: "boolean" } }, required: ["from"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_post",
    description: "Full details of one post.",
    inputSchema: { type: "object", properties: { post_id: { type: "string" } }, required: ["post_id"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "best_times",
    description: "The 3 best upcoming times to post for the given accounts, learned from their own results (avoids clashing with posts already scheduled).",
    inputSchema: { type: "object", properties: { account_ids: ACCOUNT_IDS, date: { type: "string", description: "Only this day, YYYY-MM-DD (optional)." } }, required: ["account_ids"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "create_post",
    description: "Create a post for one or more accounts. With `when` it is scheduled and goes out by itself (or waits for Pratham's OK if he switched that on); without `when` it is saved as a draft. Confirm the details with Pratham before scheduling.",
    inputSchema: { type: "object", properties: POST_FIELDS, required: ["account_ids", "type"] },
    annotations: { destructiveHint: false },
  },
  {
    name: "update_post",
    description: "Change a post that has not gone out yet: time, caption, accounts, media. Only send the fields to change. Set when to \"\" to turn it back into a draft.",
    inputSchema: { type: "object", properties: { post_id: { type: "string" }, ...POST_FIELDS }, required: ["post_id"] },
  },
  {
    name: "delete_post",
    description: "Delete a post that has not gone out yet (or remove a posted one from Social HQ's calendar; it stays on the platform).",
    inputSchema: { type: "object", properties: { post_id: { type: "string" } }, required: ["post_id"] },
    annotations: { destructiveHint: true },
  },
  {
    name: "inbox_files",
    description: "Files waiting in the Social HQ Inbox (sent through the private upload door or a link), with their media ids. Use the ids in create_post media_ids, newest first. Also returns the private upload link.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "import_link",
    description: "Download a finished photo or video into the Social HQ Inbox from a link: Google Drive share link (sharing 'Anyone with the link'), Dropbox link, a raw.githubusercontent.com link, or any public https link. Up to 500 MB. Returns the media id for create_post. To send a file from your workspace, call inbox_files and follow its how_to_send_from_a_script steps (upload straight into the Social HQ Inbox, then use the media id); a file on Pratham's Mac: stage it into the workspace first. Pratham allowed Social HQ's address in Claude's settings on 6 Dec 2026, so chats started after that can reach it. If the address still answers 403 (blocked), pass a link instead: push the file to a public GitHub repo and use its raw.githubusercontent.com link, or Google Drive with 'Anyone with the link' sharing.",
    inputSchema: { type: "object", properties: { url: { type: "string" }, name: { type: "string", description: "File name to show (optional)." }, caption: { type: "string", description: "Caption or note to keep with the file (optional)." } }, required: ["url"] },
  },
  {
    name: "search_instagram_songs",
    description: "Search Instagram's song library for Reels: licensed songs (type music) or trending original sounds (type original_sound). Without query it returns what's trending. Returns audio ids to use in create_post/update_post music {mode: \"instagram\", audio_id, name}. Instagram picks where the song starts. type music only has Meta's royalty-free tracks; famous songs (e.g. Last Christmas – Wham!, Michael Bublé, film songs) are usually found with type original_sound, searching the song and artist name: those are trending sounds from other Reels and can be added the same way (prefer a clean version of the song, not a mashup or remix, and check its duration covers the Reel).",
    inputSchema: { type: "object", properties: { account_id: { type: "string", description: "An Instagram account id from list_accounts (its library is searched)." }, query: { type: "string" }, type: { type: "string", enum: ["music", "original_sound"] } }, required: ["account_id"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "count_votes",
    description: "Count the A/B votes in the comments of an Instagram post (e.g. Mystery Choices: which door won). One vote per person; if someone changes their mind their latest comment counts. Without post_id it counts the account's newest post.",
    inputSchema: { type: "object", properties: { account_id: { type: "string" }, post_id: { type: "string", description: "Instagram media id (from get_insights topPosts or the post link). Optional." }, options: { type: "array", items: { type: "string" }, description: "The choices, default [\"A\", \"B\"]." } }, required: ["account_id"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_insights",
    description: "How the accounts are doing. Without account_id: followers, 28-day reach, engagement and growth for every account. With account_id: that account's numbers, top posts and best posting hours.",
    inputSchema: { type: "object", properties: { account_id: { type: "string" } } },
    annotations: { readOnlyHint: true },
  },
];

async function byIdMap() {
  return Object.fromEntries((await listAccounts()).map((a) => [a.id, a]));
}

async function buildMedia(args, existing = []) {
  const media = [];
  const warnings = [];
  for (const id of args.media_ids || []) {
    const found = existing.find((m) => m.id === id) || (await mediaForIds([id]))[0];
    if (found) media.push(found);
    else warnings.push(`No file with id ${id} — use inbox_files to see what's there.`);
  }
  for (const url of (args.media_urls || []).slice(0, 10)) {
    const m = await importFromLink(String(url));
    if (m.warn) warnings.push(m.warn);
    media.push({ id: m.id, kind: m.kind, name: m.name, size: m.size, mime: m.mime });
  }
  return { media, warnings };
}

export async function callTool(name, args = {}, { req, grant } = {}) {
  const who = grant?.clientName || "Claude";
  switch (name) {
    case "list_accounts": {
      const accounts = (await listAccounts()).map(publicAccount).map((a) => ({ id: a.id, platform: a.platform, name: a.name, handle: a.handle || undefined, brand: a.brand, weeklyTarget: a.cadence || undefined, status: a.status, note: a.lastError || undefined }));
      return { accounts, timezone: "All times are India time (IST, UTC+05:30)." };
    }
    case "week_plan": {
      const p = await plan({ from: args.date || null, brand: args.brand || null });
      const byId = await byIdMap();
      return {
        week: `${p.weekFrom} to ${p.weekTo}`,
        days: p.days.map((d) => ({ date: d.date, perfectTime: ist(d.perfect), posts: d.posts.map((x) => ({ id: x.id, when: ist(x.scheduledAt), status: x.status, type: x.type, accounts: (x.accountIds || []).map((id) => byId[id]?.name || id), caption: (x.caption || "").slice(0, 120), atPerfectTime: x.best })) })),
        behindTarget: p.gaps.map((g) => ({ account: g.name, accountId: g.accountId, have: g.have, want: g.want, suggestedSlot: ist(g.slot) })),
        drafts: p.drafts.map((x) => ({ id: x.id, type: x.type, caption: (x.caption || "").slice(0, 120) })),
      };
    }
    case "list_posts": {
      const from = clean(args.from, 10);
      const to = clean(args.to || addDaysKey(from, 6), 10);
      const byId = await byIdMap();
      const posts = await listPosts({ from, to, drafts: !!args.include_drafts });
      return { from, to, posts: posts.map((p) => postView(p, byId)) };
    }
    case "get_post": {
      const byId = await byIdMap();
      return postView(await getPost(clean(args.post_id, 40)), byId);
    }
    case "best_times": {
      const slots = await suggestions({ accountIds: args.account_ids || [], dateKey: args.date || null });
      return { slots: slots.map((s) => ({ when: ist(s.at), whenValue: `${istDateKey(s.at)} ${ist(s.at).slice(11, 16)}`, score: s.score, why: s.why || s.reason || undefined })) };
    }
    case "create_post": {
      const settings = await getSettings();
      const { media, warnings } = await buildMedia(args);
      const scheduledAt = parseWhen(args.when);
      const post = await createPost({
        accountIds: args.account_ids || [],
        type: args.type,
        caption: args.caption,
        captions: captionsArg(args.captions),
        title: args.title,
        link: args.link,
        firstComment: args.first_comment,
        alsoStory: !!args.also_story,
        aiGenerated: !!args.ai_label,
        trial: args.trial || "",
        cover: args.cover_media_id || args.cover_at_sec ? { mediaId: args.cover_media_id || "", atSec: Number(args.cover_at_sec) || 0 } : null,
        media,
        music: await buildMusic(args.music),
        scheduledAt,
        needsApproval: !!settings.claude?.requireApproval,
        note: args.note || `Added by ${who}`,
      });
      await logEvent("claude", `${who} ${scheduledAt ? `scheduled a ${post.type} for ${ist(scheduledAt)}` : `saved a draft ${post.type}`}`, req, { postId: post.id });
      return { created: postView(post, await byIdMap()), warnings: warnings.length ? warnings : undefined };
    }
    case "update_post": {
      const id = clean(args.post_id, 40);
      const current = await getPost(id);
      const patch = {};
      if (args.account_ids) patch.accountIds = args.account_ids;
      if (args.type) patch.type = args.type;
      for (const [k, f] of [["caption", "caption"], ["title", "title"], ["link", "link"], ["first_comment", "firstComment"], ["note", "note"]]) if (typeof args[k] === "string") patch[f] = args[k];
      if (args.captions) patch.captions = captionsArg(args.captions);
      if (typeof args.also_story === "boolean") patch.alsoStory = args.also_story;
      if (typeof args.ai_label === "boolean") patch.aiGenerated = args.ai_label;
      if (typeof args.trial === "string") patch.trial = args.trial;
      if (args.cover_media_id || args.cover_at_sec) patch.cover = { mediaId: args.cover_media_id || "", atSec: Number(args.cover_at_sec) || 0 };
      if (args.media_urls || args.media_ids) {
        const { media, warnings } = await buildMedia(args, current.media);
        patch.media = media;
        patch._warnings = warnings;
      }
      if (args.music !== undefined) patch.music = await buildMusic(args.music);
      if (args.when !== undefined) patch.scheduledAt = args.when === "" ? null : parseWhen(args.when);
      const warnings = patch._warnings;
      delete patch._warnings;
      const post = await updatePost(id, patch);
      await logEvent("claude", `${who} changed a post${post.scheduledAt ? ` (now ${ist(post.scheduledAt)})` : " (now a draft)"}`, req, { postId: id });
      return { updated: postView(post, await byIdMap()), warnings: warnings?.length ? warnings : undefined };
    }
    case "delete_post": {
      const p = await deletePost(clean(args.post_id, 40));
      await logEvent("claude", `${who} deleted a ${p.type}${p.scheduledAt ? ` planned for ${ist(p.scheduledAt)}` : ""}`, req, { postId: p.id });
      return { deleted: p.id };
    }
    case "inbox_files": {
      const files = await listInbox();
      const key = await doorKey();
      const site = (process.env.URL || (req ? new URL(req.url).origin : "")).replace(/\/$/, "");
      return {
        files: files.map((f) => ({ media_id: f.id, name: f.name, kind: f.kind, size_mb: Math.round((f.size / 1048576) * 10) / 10, sent: ist(f.at), caption: f.caption || undefined, note: f.note || undefined })),
        upload_page: site ? `${site}/upload.html#k=${key}` : undefined,
        how_to_send_from_a_script: site ? `POST ${site}/api/door/${key}/start {name,size,mime} -> {id,chunks,chunkSize}; PUT ${site}/api/door/${key}/part/{id}/{index} (raw bytes, 3 MB pieces); POST ${site}/api/door/${key}/finish/{id} {caption}. Or POST ${site}/api/door/${key}/link {url, caption}.` : undefined,
      };
    }
    case "search_instagram_songs": {
      const { getAccount, saveAccount } = await import("./accounts.mjs");
      const { platforms } = await import("./platforms/index.mjs");
      const a = await getAccount(String(args.account_id || ""));
      if (a.platform !== "instagram") throw new HttpError(400, "Use an Instagram account id.");
      const settings = await getSettings();
      const { account, changed } = await platforms.instagram.ensureToken({ account: a, settings });
      if (changed) await saveAccount(account);
      const r = await platforms.instagram.searchAudio({ settings, account, type: args.type || "music", q: args.query || "" });
      return { songs: r.items.map(({ id, title, artist, kind, durationMs, link }) => ({ audio_id: id, title, artist, type: kind, seconds: Math.round(durationMs / 1000), link })) };
    }
    case "import_link": {
      const m = await importFromLink(String(args.url || ""), { name: args.name });
      const f = await addToInbox(m, { caption: args.caption, source: "claude-link" });
      await logEvent("claude", `${who} added ${f.name} to the Inbox from a link`, req);
      return { media_id: f.id, name: f.name, kind: f.kind, size_mb: Math.round((f.size / 1048576) * 10) / 10, warning: m.warn || undefined };
    }
    case "count_votes": {
      const acc = clean(args.account_id, 80);
      const media = clean(args.post_id, 60) || (await getLatestMediaId(acc));
      const v = await countVotes(acc, media, { options: Array.isArray(args.options) ? args.options : undefined });
      return { post_id: media, winner: v.winner, tie: v.tie, votes: v.counts, percent: v.percent, people_voted: v.voters, comments_read: v.comments, not_a_vote: v.ignored };
    }
    case "get_insights": {
      if (!args.account_id) {
        const l = await insightsList();
        return {
          lastUpdated: l.lastRun,
          accounts: l.accounts.map((a) => ({ id: a.id, name: a.name, platform: a.platform, brand: a.brand, followers: a.followers, followerChange28d: a.growth28, reach28d: a.reach28, engagementRate: a.engagementRate === null ? null : `${(a.engagementRate * 100).toFixed(1)}%`, postsLast28d: a.posts28 })),
        };
      }
      const d = await insightsDetail(clean(args.account_id, 80));
      if (!d) throw new HttpError(404, "No account with that id. Use list_accounts.");
      const L = d.latest || {};
      return {
        account: { id: d.account.id, name: d.account.name, platform: d.account.platform },
        updated: L.at || null,
        followers: L.followers ?? null,
        kpis: L.kpis || [],
        topPosts: (L.posts || []).slice().sort((a, b) => (b.interactions || 0) - (a.interactions || 0)).slice(0, 5).map((p) => ({ title: p.title, type: p.type, at: ist(p.at), views: p.views, reach: p.reach, interactions: p.interactions, url: p.url })),
        bestTimes: (d.top || []).map((t) => t.label || t),
        followerHistory: (d.hist || []).slice(-14),
      };
    }
    default:
      if (name.startsWith("email_")) return await callOutTool(name, args);
      throw new HttpError(404, `Unknown tool ${name}`);
  }
}

// Email outreach tools (cold email from Pratham's Gmail inboxes).
TOOLS.push(...OUT_TOOLS);
