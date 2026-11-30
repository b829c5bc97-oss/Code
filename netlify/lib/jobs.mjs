// Background work: publishing posts and collecting insights.

import { getPost, savePost, overallStatus, duePosts, claim, releaseClaim, listPosts, forAccount } from "./posts.mjs";

const RETRY_MINUTES = 10;
export const TRIAL_REFUSED_NOTE = "Posted as a normal Reel: Instagram says this account doesn't have enough followers for Trial Reels yet, so Trial Reels are now off for it.";
import { getAccount, saveAccount, listAccounts } from "./accounts.mjs";
import { getSettings } from "./settings.mjs";
import { readAll, deleteMedia, publicVideoLink } from "./media.mjs";
import { mixSong, mixKey, pickAutoSong, findNamedSong } from "./music.mjs";
import { platforms } from "./platforms/index.mjs";
import { sendReminder } from "./notify.mjs";
import { explain, alertPostFailed, alertPostRetrying, sendAlert } from "./alerts.mjs";
import { model } from "./besttime.mjs";
import { getJSON, setJSON } from "./store.mjs";
import { internalSecret } from "./crypto.mjs";
import { errMessage, istDateKey } from "./util.mjs";

export function makeCtx(siteUrl) {
  const cache = new Map();
  const bytes = async (id) => {
    if (!cache.has(id)) cache.set(id, await readAll(id));
    return cache.get(id);
  };
  return {
    siteUrl,
    publicUrl: (id) => `${siteUrl}/m/${id}.jpg`,
    bytes,
    // Swap a file's bytes for this posting run only (e.g. the video with its song mixed in).
    put: (id, buf) => cache.set(id, buf),
    videoUrl: async (id) => await publicVideoLink(id, await bytes(id)),
  };
}

// Puts the song into the post's video for this posting run: reuses the mix made in the editor if
// nothing changed since, otherwise mixes it now.
export async function applySong(post, ctx, { mix = mixSong } = {}) {
  const m = post.music;
  const video = (post.media || []).find((x) => x.kind === "video");
  if (!m || m.mode !== "mix" || !video) return false;
  if (m.mixedId && m.mixedKey === mixKey(video.id, m)) {
    try {
      ctx.put(video.id, await readAll(m.mixedId));
      return true;
    } catch (_) { /* the ready-made mix is gone: make it again */ }
  }
  const r = await mix({ video: await ctx.bytes(video.id), song: await readAll(m.mediaId), startSec: m.startSec, musicVol: m.musicVol, voiceVol: m.voiceVol, duck: m.duck, fade: m.fade });
  ctx.put(video.id, r.buf);
  return true;
}

export async function publishPost(postId, siteUrl, { platformsOverride, mix } = {}) {
  const impl = platformsOverride || platforms;
  let post = await getPost(postId);
  if (!["scheduled", "publishing"].includes(post.status)) return post;
  post.status = "publishing";
  post.publishStartedAt = new Date().toISOString();
  post = await savePost(post);
  const settings = await getSettings();
  const ctx = makeCtx(siteUrl);
  const failures = [];
  const retrying = [];
  const music = post.music || null;
  let songError = "";
  const autoTargets = post.accountIds.filter((id) => (post.targets[id] || { status: "pending" }).status === "pending");
  if (music?.mode === "mix" && autoTargets.length) {
    try {
      await applySong(post, ctx, mix ? { mix } : {});
    } catch (e) {
      songError = `The song could not be added, so nothing was posted with a missing song: ${errMessage(e)}`;
    }
  }

  for (const accId of post.accountIds) {
    const target = post.targets[accId] || { status: "pending" };
    if (target.status !== "pending") continue;
    let account;
    try {
      account = await getAccount(accId);
    } catch (_) {
      post.targets[accId] = { status: "failed", error: "This account was removed.", at: new Date().toISOString() };
      await savePost(post);
      continue;
    }
    if (account.platform === "manual") {
      let note = "";
      try {
        const r = await sendReminder({ settings, post, account, siteUrl });
        note = r.sent ? "Reminder email sent." : "Reminder is on the Overview screen.";
      } catch (e) {
        note = `Reminder email failed (${errMessage(e)}); it is on the Overview screen.`;
      }
      post.targets[accId] = { status: "reminder", note, at: new Date().toISOString() };
      await savePost(post);
      continue;
    }
    if (music?.mode === "app" && account.platform === "instagram") {
      // First try to add the named song ourselves: famous songs are usually in Instagram's
      // trending sounds, which apps may attach. Only if it isn't there does it become a reminder.
      let why = "";
      const ig = impl.instagram;
      const oneVideo = (post.media || []).length === 1 && post.media[0].kind === "video";
      if (ig?.searchAudio && oneVideo && ["reel", "short"].includes(post.type)) {
        let fresh = account;
        let song = null;
        try {
          const t = await ig.ensureToken({ account, settings });
          fresh = t.account;
          if (t.changed) await saveAccount(fresh);
          song = await findNamedSong({
            name: music.name,
            part: music.part,
            songVol: music.keepVoice ? 60 : 100,
            videoVol: music.keepVoice ? 100 : 0,
            search: async (type, q) => (await ig.searchAudio({ settings, account: fresh, type, q })).items,
          });
          if (!song) why = `"${music.name}" isn't in Instagram's library for apps.`;
        } catch (e) {
          why = `Couldn't look the song up (${errMessage(e)}).`;
        }
        if (song) {
          let shaped = { ...forAccount(post, fresh), music: song };
          try {
            let res;
            try {
              res = await ig.publish({ settings, account: fresh, post: shaped, ctx });
            } catch (e) {
              if (!(shaped.trial && /trial reel/i.test(errMessage(e)))) throw e;
              shaped = { ...shaped, trial: "" };
              res = await ig.publish({ settings, account: fresh, post: shaped, ctx });
              res = { ...res, note: [res.note, TRIAL_REFUSED_NOTE].filter(Boolean).join(" ") };
              fresh.defaults = { ...(fresh.defaults || {}), trial: "", trialRefusedAt: new Date().toISOString() };
              await saveAccount(fresh);
            }
            const from = song.kind === "original_sound" ? `trending sound${song.artist ? ` from ${song.artist}` : ""}` : song.artist;
            const songNote = `Song added automatically: ${song.name}${from ? ` (${from})` : ""}${song.otherVersion ? `, another version of ${music.name}` : song.asked && song.asked.trim() !== String(music.name || "").trim() ? `, the backup song` : ""}.`;
            post.targets[accId] = { status: "posted", remoteId: res.remoteId || "", url: res.url || "", note: [songNote, res.note].filter(Boolean).join(" "), song: { id: song.audioId, name: song.name, artist: song.artist, kind: song.kind }, at: new Date().toISOString() };
            await savePost(post);
            continue;
          } catch (e) {
            why = `Instagram didn't post it with "${song.name}" (${errMessage(e)}).`;
          }
        }
      }
      let note = `${why ? `${why} ` : ""}Add the song in the Instagram app, then mark it as posted.`;
      try {
        const r = await sendReminder({ settings, post, account, siteUrl, song: music });
        if (r.sent) note += " Reminder email sent.";
      } catch (_) { /* the reminder is on the Overview screen anyway */ }
      try {
        await sendAlert(settings, { key: `song-${post.id}-${accId}`, title: `Post now on ${account.name}: add the song in Instagram`, text: `Song: ${music.name}${music.part ? ` (${music.part})` : ""}\n${why ? `${why}\n` : ""}Open Social HQ on your phone, tap "Share to Instagram" (the caption is copied for you), add this song, post, then tap "Mark as posted".`, link: `${siteUrl}/#/overview?reminders=1` });
      } catch (_) { /* alerts never block publishing */ }
      post.targets[accId] = { status: "reminder", note, song: true, at: new Date().toISOString() };
      await savePost(post);
      continue;
    }
    const p = impl[account.platform];
    try {
      if (songError) throw new Error(songError);
      const { account: fresh, changed } = await p.ensureToken({ account, settings });
      if (changed) await saveAccount(fresh);
      let shaped = forAccount(post, fresh);
      let songNote = "";
      const auto = fresh.defaults?.autoSong;
      const oneVideo = (shaped.media || []).length === 1 && shaped.media[0].kind === "video";
      if (account.platform === "instagram" && auto?.on && !shaped.music && oneVideo && ["reel", "short"].includes(shaped.type) && p.searchAudio) {
        // This account adds a song from Instagram's library to every Reel by itself.
        try {
          const usedKey = `autosong/${fresh.id}`;
          const recent = (await getJSON(usedKey))?.recent || [];
          const song = await pickAutoSong({ post: shaped, auto, recent, search: async (w) => (await p.searchAudio({ settings, account: fresh, type: "music", q: w })).items });
          if (song) {
            shaped = { ...shaped, music: song };
            songNote = `Song picked automatically: ${song.name}${song.artist ? ` – ${song.artist}` : ""}.`;
            await setJSON(usedKey, { recent: [song.audioId, ...recent.filter((x) => x !== song.audioId)].slice(0, 12) });
          }
        } catch (e) {
          songNote = `No song added (${errMessage(e)}).`;
        }
      }
      let res;
      try {
        try {
          res = await p.publish({ settings, account: fresh, post: shaped, ctx });
        } catch (e) {
          // An automatic song must never stop the post: send it without the song instead.
          if (!(shaped.music?.auto && /didn't accept the song|could not make a link/i.test(errMessage(e)))) throw e;
          songNote = `Posted without a song: ${errMessage(e)}`;
          shaped = { ...shaped, music: null };
          res = await p.publish({ settings, account: fresh, post: shaped, ctx });
        }
      } catch (e) {
        // Instagram refuses Trial Reels on smaller accounts. Never lose the post over it:
        // send it as a normal Reel straight away and stop asking for trials on that account.
        if (!(shaped.trial && account.platform === "instagram" && /trial reel/i.test(errMessage(e)))) throw e;
        res = await p.publish({ settings, account: fresh, post: { ...shaped, trial: "" }, ctx });
        res = { ...res, note: [res.note, TRIAL_REFUSED_NOTE].filter(Boolean).join(" ") };
        fresh.defaults = { ...(fresh.defaults || {}), trial: "", trialRefusedAt: new Date().toISOString() };
        await saveAccount(fresh);
      }
      if (songNote) res = { ...res, note: [songNote, res.note].filter(Boolean).join(" ") };
      post.targets[accId] = { status: "posted", remoteId: res.remoteId || "", url: res.url || "", note: res.note || "", at: new Date().toISOString() };
      if (fresh.status !== "ok" && fresh.status !== "reminder") {
        fresh.status = "ok";
        fresh.lastError = "";
        await saveAccount(fresh);
      }
    } catch (e) {
      const why = explain(e, account.platform);
      const tries = target.tries || 0;
      const ageH = (Date.now() - new Date(post.scheduledAt).getTime()) / 3600000;
      if (why.kind === "paused" && ageH < 48) {
        // Keep trying every 20 minutes (for up to 2 days) until Meta lifts the pause.
        const retryAt = new Date(Date.now() + 20 * 60000).toISOString();
        post.targets[accId] = { status: "pending", tries, retryAt, lastError: errMessage(e), reason: why.reason, paused: true };
        retrying.push({ account, why, retryAt, paused: true });
      } else if (why.retry && why.kind !== "paused" && tries < 1) {
        // One automatic retry, 10 minutes later. Most network and "busy" errors clear by then.
        const retryAt = new Date(Date.now() + RETRY_MINUTES * 60000).toISOString();
        post.targets[accId] = { status: "pending", tries: tries + 1, retryAt, lastError: errMessage(e), reason: why.reason };
        retrying.push({ account, why, retryAt });
      } else {
        post.targets[accId] = { status: "failed", error: errMessage(e), reason: why.reason, fix: why.fix, tries: tries + 1, at: new Date().toISOString() };
        failures.push({ account, why, retried: tries >= 1 });
      }
      if (why.kind === "login") {
        account.status = "error";
        account.lastError = why.reason;
        await saveAccount(account);
      }
    }
    await savePost(post);
  }

  const waiting = Object.values(post.targets).filter((t) => t.status === "pending" && t.retryAt);
  if (waiting.length) {
    post.status = "scheduled";
    post.retryAt = waiting.map((t) => t.retryAt).sort()[0];
    post.retryRound = (post.retryRound || 0) + 1;
    await savePost(post);
    await releaseClaim(post.id);
  } else {
    post.retryAt = null;
    post.status = overallStatus(post);
    post.publishedAt = new Date().toISOString();
    await savePost(post);
  }
  for (const r of retrying) {
    try {
      if (r.paused) {
        await sendAlert(settings, { key: `paused-${r.account.platform}-${new Date().toISOString().slice(0, 10)}`, title: `${r.account.platform === "facebook" ? "Facebook" : "Instagram"} posting is paused by Meta`, text: `${r.why.reason}\nScheduled posts wait and go out by themselves once the check is done.`, link: "https://developers.facebook.com/apps/" });
      } else await alertPostRetrying(settings, { post, account: r.account, why: r.why, siteUrl, retryAt: r.retryAt });
    } catch (_) { /* alerts never block publishing */ }
  }
  for (const f of failures) {
    try {
      await alertPostFailed(settings, { post, account: f.account, why: f.why, siteUrl, retried: f.retried });
    } catch (_) { /* alerts never block publishing */ }
  }
  if (waiting.length) return post;

  // Free storage once everything is out and nothing needs a manual repost.
  const allPosted = Object.values(post.targets).every((t) => t.status === "posted");
  if (allPosted) {
    for (const m of [...post.media, ...(post.music?.mediaId ? [{ id: post.music.mediaId }] : []), ...(post.music?.mixedId ? [{ id: post.music.mixedId }] : [])]) {
      try {
        await deleteMedia(m.id);
      } catch (_) { /* already gone */ }
    }
    post.mediaDeleted = true;
    await savePost(post);
  }
  return post;
}

// Hand a claimed post to the background publisher. If that fails, release the claim so the
// next scheduler run (5 minutes later) tries again.
export async function triggerPublish(siteUrl, postId) {
  try {
    const res = await fetch(`${siteUrl}/internal/publish`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hq-secret": internalSecret() },
      body: JSON.stringify({ postId }),
    });
    if (res.status === 202 || res.ok) return true;
    console.error("Publisher answered", res.status);
  } catch (e) {
    console.error("Could not start publisher:", errMessage(e));
  }
  await releaseClaim(postId);
  return false;
}

// A publish job that has been "going out" for over 20 minutes has died (the background limit is 15).
async function recoverStale(now) {
  const today = istDateKey(now);
  const posts = await listPosts({ from: istDateKey(new Date(now.getTime() - 2 * 86400000)), to: today });
  for (const p of posts) {
    if (p.status !== "publishing") continue;
    const started = new Date(p.publishStartedAt || p.updatedAt || 0).getTime();
    if (now.getTime() - started < 20 * 60000) continue;
    for (const t of Object.values(p.targets || {})) if (t.status === "pending") Object.assign(t, { status: "failed", error: "Timed out while uploading. Press Retry." });
    p.status = overallStatus({ ...p, status: "done" });
    await savePost(p);
  }
}

export async function runScheduler(siteUrl, now = new Date()) {
  await recoverStale(now);
  const due = await duePosts(now);
  const fired = [];
  for (const p of due) {
    if (await claim(p.id)) {
      if (await triggerPublish(siteUrl, p.id)) fired.push(p.id);
    }
  }
  // Heartbeat: the Overview shows "Automatic posting: running" from this, and the watchdog alerts if it stops.
  await setJSON("meta/scheduler-run", { at: now.toISOString(), due: due.length, fired: fired.length });
  return fired;
}

// Watchdog (its own timer): tells you at once if automatic posting has stopped or a post is overdue,
// and gives overdue posts another push. This is what would have caught the missed 6 PM and 8 PM posts.
export async function runWatchdog(siteUrl, now = new Date()) {
  const { timingOf } = await import("./posts.mjs");
  const settings = await getSettings();
  const beat = await getJSON("meta/scheduler-run");
  const silentMin = beat?.at ? Math.round((now.getTime() - new Date(beat.at).getTime()) / 60000) : null;
  const from = istDateKey(new Date(now.getTime() - 2 * 86400000));
  const posts = await listPosts({ from, to: istDateKey(now) });
  const overdue = posts.filter((p) => timingOf(p, now).overdueMin > 0);
  const out = { silentMin, overdue: overdue.length, alerted: [] };
  if (silentMin === null || silentMin > 15) {
    const r = await sendAlert(settings, {
      key: `posting-stopped-${istDateKey(now)}-${Math.floor(now.getTime() / 3600000)}`,
      title: "Automatic posting has stopped",
      text: silentMin === null ? "The posting timer has never run on this site." : `The posting timer last ran ${silentMin} minutes ago. Scheduled posts won't go out until it runs again.`,
      link: `${siteUrl}/#/overview`,
    });
    if (!r.skipped) out.alerted.push("stopped");
  }
  for (const p of overdue) {
    const mins = timingOf(p, now).overdueMin;
    const r = await sendAlert(settings, {
      key: `overdue-${p.id}`,
      title: `Post is ${mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins} min`} late and not out yet`,
      text: `${(p.caption || p.title || "").replace(/\s+/g, " ").slice(0, 70)}\nSocial HQ is trying it again now.`,
      link: `${siteUrl}/#/create?id=${p.id}`,
    });
    if (!r.skipped) out.alerted.push(p.id);
  }
  if (overdue.length) out.fired = await runScheduler(siteUrl, now);
  await setJSON("meta/watchdog-run", { at: now.toISOString(), ...out });
  return out;
}

export async function collectInsights({ only, platformsOverride } = {}) {
  const impl = platformsOverride || platforms;
  const settings = await getSettings();
  const accounts = await listAccounts();
  const today = istDateKey(new Date());
  const results = [];
  for (const account of accounts) {
    if (only && account.id !== only) continue;
    if (account.platform === "manual") continue;
    const p = impl[account.platform];
    if (!p) continue;
    try {
      const { account: fresh, changed } = await p.ensureToken({ account, settings });
      const snap = await p.insights({ settings, account: fresh });
      snap.at = new Date().toISOString();
      await setJSON(`ins/${fresh.id}/latest`, snap);
      if (typeof snap.followers === "number" || typeof snap.reach7 === "number") {
        const hist = ((await getJSON(`ins/${fresh.id}/hist`)) || []).filter((h) => h.d !== today);
        hist.push({ d: today, followers: snap.followers ?? null, reach7: snap.reach7 ?? null });
        await setJSON(`ins/${fresh.id}/hist`, hist.slice(-120));
      }
      await setJSON(`bt/${fresh.id}`, model(fresh, snap));
      if (impl[fresh.platform]?.analysisPosts) {
        try {
          const { collectAnalysis } = await import("./analysis.mjs");
          await collectAnalysis({ account: fresh, settings, impl });
        } catch (_) { /* analysis is refreshed next run */ }
      }
      if (snap.avatar && (snap.avatar !== fresh.avatar || !fresh.avatarCached || Date.now() - new Date(fresh.avatarAt || 0) > 3 * 86400000)) {
        const { cacheAvatar } = await import("./avatars.mjs");
        if (!(await cacheAvatar(fresh, snap.avatar))) fresh.avatar = snap.avatar;
      }
      if (fresh.platform === "pinterest" && impl.pinterest.refreshBoards) {
        try {
          await impl.pinterest.refreshBoards(fresh);
        } catch (_) { /* keep old boards */ }
      }
      if (fresh.status === "error") fresh.status = "ok";
      fresh.lastError = "";
      fresh.insightsAt = snap.at;
      await saveAccount(fresh);
      results.push({ id: fresh.id, ok: true });
      void changed;
    } catch (e) {
      account.lastError = errMessage(e);
      if (e.authProblem) account.status = "error";
      await saveAccount(account);
      results.push({ id: account.id, ok: false, error: errMessage(e) });
    }
  }
  if (!only && !platformsOverride) {
    try {
      const { refreshCompetitors } = await import("./competitors.mjs");
      await refreshCompetitors();
    } catch (_) { /* competitor numbers are a bonus; never fail the run */ }
    // Once a day: check every login and warn before one ends.
    try {
      const last = await getJSON("meta/logincheck");
      if (!last || Date.now() - new Date(last.at).getTime() > 20 * 3600000) {
        const { checkLogins } = await import("./logincheck.mjs");
        const r = await checkLogins({ siteUrl: (process.env.URL || "").replace(/\/$/, "") });
        await setJSON("meta/logincheck", { at: new Date().toISOString(), ...r });
      }
    } catch (e) {
      console.error("Login check failed:", errMessage(e));
    }
  }
  await setJSON("meta/insights-run", { at: new Date().toISOString(), results });
  return results;
}

export async function getModel(account) {
  return (await getJSON(`bt/${account.id}`)) || model(account, null);
}
