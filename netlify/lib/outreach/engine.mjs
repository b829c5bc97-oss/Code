// The email timer: every run (every 5 minutes, with the posting timer) it
//   1. reads each inbox for new replies and bounces, sorts them and stops follow-ups,
//   2. sends the next due emails, slowly: one per inbox per run at most, inside each
//      campaign's sending hours, within each inbox's daily limit (which grows slowly),
//   3. once a day, sends Pratham a summary.

import dns from "node:dns/promises";
import { getJSON, setJSON, del, setMany } from "../store.mjs";
import { randomId } from "../crypto.mjs";
import { getSettings } from "../settings.mjs";
import { sendAlert } from "../alerts.mjs";
import { pushAll } from "../push.mjs";
import { errMessage, istDateKey, istParts, HttpError } from "../util.mjs";
import {
  K, hash, normEmail, EMAIL_RE, domainOf, listInboxes, getInbox, getInboxState, saveInboxState,
  listCampaigns, getCampaign, saveCampaign, getStats, saveStats, getLead, saveLead, getDue, saveDue, getLidx,
  getSuppress, suppress, isSuppressed, normaliseLead, getOutSettings, replySortKey, saveReply, LABEL_TEXT,
} from "./data.mjs";
import { buildEmail, escHtml } from "./template.mjs";
import { sendMail, fetchNew, freshPart } from "./mail.mjs";
import { classifyReply } from "./classify.mjs";

const MIN = 60000;
const DAY = 86400000;

// ---------- time ----------
export function localParts(date, tz = "Asia/Kolkata") {
  const f = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short" });
  const p = Object.fromEntries(f.formatToParts(new Date(date)).map((x) => [x.type, x.value]));
  const dow = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[p.weekday];
  return { dateKey: `${p.year}-${p.month}-${p.day}`, h: Number(p.hour), min: Number(p.minute), dow };
}

export function inWindow(c, now = new Date()) {
  const lp = localParts(now, c.timezone || "Asia/Kolkata");
  const days = c.days?.length ? c.days : [1, 2, 3, 4, 5];
  if (!days.includes(lp.dow)) return false;
  const start = c.startHour ?? 10;
  const end = c.endHour ?? 17;
  const m = lp.h * 60 + lp.min;
  return m >= start * 60 && m < end * 60;
}

// Today's limit for an inbox: starts at rampStart and grows by rampStep each day up to dailyLimit.
export function limitToday(inbox, now = new Date()) {
  if (!inbox.rampOn) return inbox.dailyLimit;
  const days = Math.max(0, Math.floor((now.getTime() - new Date(inbox.rampFrom || inbox.createdAt || now).getTime()) / DAY));
  return Math.min(inbox.dailyLimit, inbox.rampStart + inbox.rampStep * days);
}

// Minutes to wait after a send, so a day's emails spread over about 8 hours, with some randomness.
export function gapMinutes(limit, rnd = Math.random) {
  const base = Math.max(8, Math.min(45, 480 / Math.max(1, limit)));
  return Math.round(base * (0.7 + rnd() * 0.6));
}

function freshState(st, now) {
  const dk = istDateKey(now);
  if (st.day !== dk) {
    st.day = dk;
    st.sentToday = 0;
    st.bouncesToday = 0;
  }
  return st;
}

// ---------- lock (so two timer runs never send the same email twice) ----------
async function takeLock(now) {
  const r = await setJSON(K.lock, { at: now.toISOString() }, { onlyIfNew: true });
  if (r?.modified) return true;
  const cur = await getJSON(K.lock);
  if (cur?.at && now.getTime() - new Date(cur.at).getTime() < 4 * MIN) return false;
  await setJSON(K.lock, { at: now.toISOString() });
  return true;
}
async function dropLock() {
  await del(K.lock).catch(() => {});
}

// ---------- leads ----------
const FREE = new Set(["gmail.com", "googlemail.com", "yahoo.com", "yahoo.co.in", "outlook.com", "hotmail.com", "live.com", "icloud.com", "rediffmail.com", "aol.com", "proton.me", "protonmail.com", "zoho.com", "yandex.com", "mail.ru"]);
let mxImpl = null;
export function _setMxImpl(f) { mxImpl = f; }

async function domainHasMail(domain) {
  if (FREE.has(domain)) return true;
  if (mxImpl) return mxImpl(domain);
  const t = new Promise((res) => setTimeout(() => res("timeout"), 4000));
  try {
    const r = await Promise.race([dns.resolveMx(domain), t]);
    if (r === "timeout") return null;
    return Array.isArray(r) && r.length > 0;
  } catch (e) {
    if (["ENOTFOUND", "ENODATA", "NXDOMAIN", "ESERVFAIL"].includes(e.code)) {
      try { const a = await dns.resolve4(domain); return a.length > 0 ? true : false; } catch (_) { return false; }
    }
    return null;
  }
}

export async function importLeads(campId, rows, { now = new Date(), checkMx = true } = {}) {
  const c = await getCampaign(campId);
  const supp = await getSuppress();
  const lidx = await getLidx(campId);
  const due = await getDue(campId);
  const others = {};
  if (c.skipOtherCampaigns !== false) {
    for (const oc of await listCampaigns()) {
      if (oc.id === campId) continue;
      for (const e of Object.keys(await getLidx(oc.id))) others[e] = oc.name;
    }
  }
  const res = { added: 0, duplicates: 0, suppressed: 0, invalid: 0, inOtherCampaign: 0, noMailServer: 0, skipped: [] };
  const seen = new Set();
  const cand = [];
  for (const row of (rows || []).slice(0, 5000)) {
    const L = normaliseLead(row);
    const e = L.email;
    if (!e || !EMAIL_RE.test(e)) { res.invalid++; if (res.skipped.length < 50) res.skipped.push({ email: e || "(empty)", why: "not a valid email address" }); continue; }
    if (seen.has(e) || lidx[e]) { res.duplicates++; continue; }
    seen.add(e);
    if (isSuppressed(supp, e)) { res.suppressed++; if (res.skipped.length < 50) res.skipped.push({ email: e, why: "on the do-not-email list" }); continue; }
    if (others[e]) { res.inOtherCampaign++; if (res.skipped.length < 50) res.skipped.push({ email: e, why: `already in “${others[e]}”` }); continue; }
    cand.push(L);
  }
  // Check each company's domain can receive email (free, catches typos and dead companies).
  if (checkMx && cand.length) {
    const cache = (await getJSON(K.mx)) || {};
    const domains = [...new Set(cand.map((l) => domainOf(l.email)))].filter((d) => !cache[d] || now.getTime() - new Date(cache[d].at).getTime() > 30 * DAY).slice(0, 150);
    for (let i = 0; i < domains.length; i += 10) {
      const part = domains.slice(i, i + 10);
      const ok = await Promise.all(part.map(domainHasMail));
      part.forEach((d, j) => { if (ok[j] !== null) cache[d] = { ok: ok[j], at: now.toISOString() }; });
    }
    const keys = Object.keys(cache);
    if (keys.length > 6000) for (const k of keys.slice(0, keys.length - 6000)) delete cache[k];
    await setJSON(K.mx, cache);
    for (let i = cand.length - 1; i >= 0; i--) {
      const d = domainOf(cand[i].email);
      if (cache[d] && cache[d].ok === false) {
        res.noMailServer++;
        if (res.skipped.length < 50) res.skipped.push({ email: cand[i].email, why: `${d} can't receive email` });
        cand.splice(i, 1);
      }
    }
  }
  const items = [];
  for (const L of cand) {
    const id = randomId(8);
    const lead = { id, campaignId: campId, ...L, status: "active", step: 0, nextAt: null, addedAt: now.toISOString(), msgIds: [], sent: [] };
    items.push({ k: K.lead(campId, id), v: lead });
    lidx[L.email] = id;
    due[id] = [0, 0];
    res.added++;
  }
  if (items.length) {
    await setMany(items);
    await setJSON(K.lidx(campId), lidx);
    await saveDue(campId, due);
  }
  return res;
}

export async function removeLead(campId, leadId) {
  const lead = await getLead(campId, leadId);
  if (!lead) throw new HttpError(404, "Person not found.");
  const due = await getDue(campId);
  delete due[leadId];
  await saveDue(campId, due);
  const lidx = await getLidx(campId);
  delete lidx[lead.email];
  await setJSON(K.lidx(campId), lidx);
  await del(K.lead(campId, leadId));
}

export async function setLeadStatus(campId, leadId, status) {
  const lead = await getLead(campId, leadId);
  if (!lead) throw new HttpError(404, "Person not found.");
  const due = await getDue(campId);
  if (status === "active") {
    const c = await getCampaign(campId);
    if (lead.step >= c.steps.length) throw new HttpError(400, "This person already got every email in the campaign.");
    lead.status = "active";
    due[leadId] = [0, lead.step];
  } else {
    lead.status = status;
    delete due[leadId];
  }
  await saveLead(lead);
  await saveDue(campId, due);
  return lead;
}

// ---------- sending ----------
function newMessageId(inbox) {
  return `<${randomId(14)}.${Date.now().toString(36)}@${domainOf(inbox.email) || "mail.local"}>`;
}

export function emailFor(c, lead, stepIndex, inbox, siteUrl) {
  const step = c.steps[stepIndex];
  const firstSubject = lead.sent?.[0]?.subject || "";
  return buildEmail(step, lead, { siteUrl, campaignId: c.id, leadId: lead.id, email: lead.email, inbox, stepIndex, optOutLine: c.optOutLine, trackClicks: c.trackClicks, firstSubject });
}

function smtpKind(e) {
  const s = `${e?.responseCode || ""} ${e?.code || ""} ${errMessage(e)}`.toLowerCase();
  if (/eauth|535|534|username and password not accepted|invalid login|application-specific password|authentication/.test(s)) return "login";
  if (/daily user sending limit|sending limit exceeded|5\.4\.5|quota|too many (messages|recipients)|rate limit|454 4\.7\.0|421 4\.7\.0/.test(s)) return "limit";
  if (/5\.1\.1|5\.1\.2|5\.1\.10|user unknown|no such user|does not exist|recipient address rejected|mailbox unavailable|550[ -]5\.1/.test(s)) return "recipient";
  if (/etimedout|econnreset|econnrefused|esocket|timeout|enotfound|connection closed|greeting/.test(s)) return "network";
  return "other";
}

async function alert(title, text, key, siteUrl, hash = "#/email") {
  try {
    const settings = await getSettings();
    await sendAlert(settings, { key, title, text, link: `${siteUrl || ""}/${hash}` });
  } catch (e) { console.error("Email alert failed", e); }
}

async function bumpStats(campId, fn) {
  const s = await getStats(campId);
  fn(s);
  await saveStats(s);
  return s;
}

function trimDays(obj, keep = 70) {
  const keys = Object.keys(obj || {}).sort();
  for (const k of keys.slice(0, Math.max(0, keys.length - keep))) delete obj[k];
}

// Sends one step to one person from one inbox, and records everything.
export async function sendStep({ c, lead, inbox, stepIndex, siteUrl, now = new Date() }) {
  const msg = emailFor(c, lead, stepIndex, inbox, siteUrl);
  const messageId = newMessageId(inbox);
  const headers = {};
  if (c.unsubHeader !== false && siteUrl) {
    const { unsubUrl } = await import("./template.mjs");
    headers["List-Unsubscribe"] = `<mailto:${inbox.email}?subject=unsubscribe>, <${unsubUrl({ siteUrl, email: lead.email, campaignId: c.id })}>`;
    headers["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click";
  }
  const prev = (lead.msgIds || []).filter(Boolean);
  // Mark first, so a crash after sending can never send the same step twice.
  lead.sending = { step: stepIndex, at: now.toISOString(), inboxId: inbox.id };
  await saveLead(lead);
  const r = await sendMail(inbox, {
    to: lead.email,
    toName: [lead.first_name, lead.last_name].filter(Boolean).join(" ") || undefined,
    subject: msg.subject,
    text: msg.text,
    html: msg.html,
    messageId,
    inReplyTo: stepIndex > 0 && prev.length ? prev[prev.length - 1] : undefined,
    references: stepIndex > 0 ? prev : undefined,
    headers,
  });
  const mid = r?.messageId || messageId;
  delete lead.sending;
  lead.inboxId = inbox.id;
  lead.msgIds = [...prev, mid];
  lead.sent = [...(lead.sent || []), { step: stepIndex, at: now.toISOString(), subject: msg.subject, inboxId: inbox.id }];
  lead.lastSentAt = now.toISOString();
  lead.step = stepIndex + 1;
  const due = await getDue(c.id);
  if (lead.step < c.steps.length) {
    lead.nextAt = new Date(now.getTime() + (c.steps[lead.step].delayDays || 3) * DAY).toISOString();
    if (lead.status === "active") due[lead.id] = [new Date(lead.nextAt).getTime(), lead.step];
  } else {
    lead.nextAt = null;
    if (lead.status === "active") lead.status = "done";
    delete due[lead.id];
  }
  await saveLead(lead);
  await saveDue(c.id, due);
  await setJSON(K.msg(hash(mid)), { c: c.id, l: lead.id, i: inbox.id });
  await setJSON(K.addr(hash(lead.email)), { c: c.id, l: lead.id });
  const dk = istDateKey(now);
  await bumpStats(c.id, (s) => {
    s.sent = (s.sent || 0) + 1;
    s.steps = s.steps || {};
    s.steps[stepIndex] = (s.steps[stepIndex] || 0) + 1;
    s.days = s.days || {};
    s.days[dk] = (s.days[dk] || 0) + 1;
    trimDays(s.days);
    s.lastSentAt = now.toISOString();
  });
  return { messageId: mid, subject: msg.subject };
}

// After a crash mid-send: treat it as sent (better one missed follow-up than a double email).
async function recoverSending(c, lead, now) {
  if (!lead.sending) return false;
  if (now.getTime() - new Date(lead.sending.at).getTime() < 15 * MIN) return true;
  const stepIndex = lead.sending.step;
  delete lead.sending;
  lead.step = Math.max(lead.step || 0, stepIndex + 1);
  lead.sent = [...(lead.sent || []), { step: stepIndex, at: now.toISOString(), subject: "(unsure if it went out: the send was interrupted)", inboxId: lead.inboxId }];
  const due = await getDue(c.id);
  if (lead.step < c.steps.length) {
    lead.nextAt = new Date(now.getTime() + (c.steps[lead.step].delayDays || 3) * DAY).toISOString();
    due[lead.id] = [new Date(lead.nextAt).getTime(), lead.step];
  } else {
    lead.status = "done";
    delete due[lead.id];
  }
  await saveLead(lead);
  await saveDue(c.id, due);
  return true;
}

async function sendDue({ siteUrl, now, inboxes, log }) {
  const supp = await getSuppress();
  const camps = (await listCampaigns()).filter((c) => c.status === "active");
  const ready = new Map();
  for (const ib of inboxes) {
    const st = freshState(ib._state, now);
    const lim = limitToday(ib, now);
    const blocked = ib.paused || st.autoPaused || st.loginError || (st.blockedUntil && now < new Date(st.blockedUntil));
    if (!blocked && st.sentToday < lim && (!st.nextSendAt || now >= new Date(st.nextSendAt))) ready.set(ib.id, { ib, st, lim });
  }
  if (!ready.size) return;
  const dk = istDateKey(now);
  for (const c of camps) {
    if (!ready.size) break;
    if (!c.steps?.length || !c.inboxIds?.length || !inWindow(c, now)) continue;
    const stats = await getStats(c.id);
    let capLeft = c.dailyCap ? c.dailyCap - (stats.days?.[dk] || 0) : Infinity;
    if (capLeft <= 0) continue;
    const due = await getDue(c.id);
    // Follow-ups first (keeps conversations on time), then new people, oldest first.
    const list = Object.entries(due).filter(([, v]) => v[0] <= now.getTime()).sort((a, b) => (b[1][1] > 0) - (a[1][1] > 0) || a[1][0] - b[1][0]);
    for (const [leadId] of list) {
      if (!ready.size || capLeft <= 0) break;
      const lead = await getLead(c.id, leadId);
      if (!lead || lead.status !== "active") {
        delete due[leadId];
        await saveDue(c.id, due);
        continue;
      }
      if (await recoverSending(c, lead, now)) continue;
      if (isSuppressed(supp, lead.email)) {
        await setLeadStatus(c.id, leadId, "unsubscribed");
        continue;
      }
      if (lead.step >= c.steps.length) { await setLeadStatus(c.id, leadId, "done"); continue; }
      // Follow-ups go from the same inbox as the first email.
      let pick = null;
      if (lead.inboxId) {
        pick = ready.get(lead.inboxId) || null;
        if (!pick) continue;
      } else {
        const opts = c.inboxIds.map((id) => ready.get(id)).filter(Boolean).sort((a, b) => a.st.sentToday / a.lim - b.st.sentToday / b.lim);
        pick = opts[0] || null;
        if (!pick) continue;
      }
      const { ib, st, lim } = pick;
      try {
        const r = await sendStep({ c, lead, inbox: ib, stepIndex: lead.step, siteUrl, now });
        st.sentToday++;
        st.lastSentAt = now.toISOString();
        st.nextSendAt = new Date(now.getTime() + gapMinutes(lim) * MIN).toISOString();
        st.lastError = null;
        capLeft--;
        log.push({ sent: lead.email, from: ib.email, campaign: c.name, step: lead.step, subject: r.subject });
      } catch (e) {
        const kind = smtpKind(e);
        const text = errMessage(e).slice(0, 300);
        if (lead.sending) { delete lead.sending; await saveLead(lead); }
        if (kind === "recipient") {
          await markBounced(c, lead, now, text);
          st.bouncesToday = (st.bouncesToday || 0) + 1;
        } else if (kind === "login") {
          st.loginError = { at: now.toISOString(), text };
          await alert(`Email inbox ${ib.email} can't log in`, "Google refused the app password. Open Email → Inboxes and paste a new app password.", `out-login-${ib.id}-${dk}`, siteUrl, "#/email-inboxes");
        } else if (kind === "limit") {
          const p = istParts(now);
          st.blockedUntil = new Date(Date.UTC(p.y, p.m - 1, p.d + 1, 0, 30) - 330 * MIN).toISOString();
          await alert(`Gmail limit reached on ${ib.email}`, "Gmail stopped sending from this inbox for today. Social HQ tries again tomorrow. Consider a lower daily limit.", `out-limit-${ib.id}-${dk}`, siteUrl, "#/email-inboxes");
        }
        st.lastError = { at: now.toISOString(), kind, text };
        st.nextSendAt = new Date(now.getTime() + 10 * MIN).toISOString();
        log.push({ error: text, kind, to: lead.email, from: ib.email });
      }
      await saveInboxState(st);
      ready.delete(ib.id);
      // Too many bounces today: stop this inbox before Google notices.
      if (st.sentToday >= 10 && (st.bouncesToday || 0) / st.sentToday > 0.08 && !st.autoPaused) {
        st.autoPaused = { at: now.toISOString(), why: `${st.bouncesToday} of ${st.sentToday} emails bounced today` };
        await saveInboxState(st);
        await alert(`Paused ${ib.email}: too many bounces`, `${st.autoPaused.why}. Check the lead list for bad addresses, then switch the inbox back on.`, `out-bounce-${ib.id}-${dk}`, siteUrl, "#/email-inboxes");
      }
    }
  }
}

async function markBounced(c, lead, now, why = "") {
  lead.status = "bounced";
  lead.bounce = { at: now.toISOString(), why: String(why).slice(0, 300) };
  await saveLead(lead);
  const due = await getDue(c.id);
  delete due[lead.id];
  await saveDue(c.id, due);
  await suppress([lead.email], "bounced");
  await bumpStats(c.id, (s) => { s.bounced = (s.bounced || 0) + 1; });
}

// ---------- reading replies ----------
async function findLead(m, inbox) {
  const ids = [m.inReplyTo, ...(m.references || [])].filter(Boolean);
  for (const id of ids.reverse()) {
    const hit = await getJSON(K.msg(hash(id)));
    if (hit) return hit;
  }
  if (m.from) {
    const hit = await getJSON(K.addr(hash(m.from)));
    if (hit) return hit;
  }
  return null;
}

async function bounceTarget(m) {
  const cands = new Set(m.failedRecipients || []);
  for (const e of String(m.text || "").match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) || []) cands.add(e.toLowerCase());
  for (const e of cands) {
    const hit = await getJSON(K.addr(hash(e)));
    if (hit) return { ...hit, email: e };
  }
  return null;
}

export async function handleIncoming(m, inbox, { siteUrl, now = new Date(), outSettings, log = [] } = {}) {
  if (!m || m.parseError || !m.from || m.from === inbox.email) return null;
  const { isBounce } = await import("./classify.mjs");
  if (isBounce(m)) {
    const t = await bounceTarget(m);
    if (!t) return null;
    const c = await getCampaign(t.c).catch(() => null);
    const lead = c && (await getLead(t.c, t.l));
    if (!lead || lead.status === "bounced") return null;
    await markBounced(c, lead, now, freshPart(m.text).slice(0, 300));
    // During a timer run the inbox's state is saved once at the end; otherwise save it here.
    const st = inbox._state || freshState(await getInboxState(inbox.id), now);
    st.bouncesToday = (st.bouncesToday || 0) + 1;
    if (!inbox._state) await saveInboxState(st);
    log.push({ bounce: lead.email, campaign: c.name });
    return { bounce: lead.email };
  }
  const hit = await findLead(m, inbox);
  if (!hit) return null;
  const c = await getCampaign(hit.c).catch(() => null);
  const lead = c && (await getLead(hit.c, hit.l));
  if (!c || !lead) return null;
  const fresh = freshPart(m.text) || String(m.text || "").slice(0, 2000);
  const cls = await classifyReply(m, fresh, { settings: outSettings, context: { brand: c.brand, firstSubject: lead.sent?.[0]?.subject, fromName: inbox.fromName } });
  const key = replySortKey(m.date || now);
  const reply = {
    key, at: m.date || now.toISOString(), seenAt: now.toISOString(),
    inboxId: inbox.id, inboxEmail: inbox.email, campaignId: c.id, campaignName: c.name, brand: c.brand || "",
    leadId: lead.id, leadEmail: lead.email, leadName: [lead.first_name, lead.last_name].filter(Boolean).join(" "), company: lead.company || "",
    from: m.from, fromName: m.fromName || "", subject: m.subject || "", fresh: fresh.slice(0, 6000), text: String(m.text || "").slice(0, 12000),
    messageId: m.messageId || "", references: (m.references || []).slice(-10),
    label: cls.label, by: cls.by, reason: cls.reason || "", suggestedReply: cls.suggestedReply || "", aiError: cls.aiError || undefined,
    handled: cls.label === "ooo", answers: [],
  };
  await saveReply(reply);
  const due = await getDue(c.id);
  if (cls.label === "ooo") {
    // Away message: keep the sequence but wait 3 more days.
    if (lead.status === "active" && due[lead.id]) {
      const later = Math.max(due[lead.id][0], now.getTime() + 3 * DAY);
      due[lead.id] = [later, due[lead.id][1]];
      lead.nextAt = new Date(later).toISOString();
      await saveDue(c.id, due);
    }
    lead.lastReplyAt = reply.at;
    lead.replyLabel = "ooo";
    await saveLead(lead);
  } else {
    const wasReplied = ["replied", "unsubscribed", "stopped"].includes(lead.status);
    lead.status = cls.label === "unsubscribe" ? "unsubscribed" : cls.label === "not_interested" ? "stopped" : "replied";
    lead.replyLabel = cls.label;
    lead.lastReplyAt = reply.at;
    lead.nextAt = null;
    delete due[lead.id];
    await saveLead(lead);
    await saveDue(c.id, due);
    if (cls.label === "unsubscribe" || cls.label === "not_interested") await suppress([lead.email], cls.label === "unsubscribe" ? "asked to stop" : "not interested");
    await bumpStats(c.id, (s) => {
      if (!wasReplied) s.replied = (s.replied || 0) + 1;
      if (cls.label === "interested" && lead.countedInterested !== true) s.interested = (s.interested || 0) + 1;
      if (cls.label === "unsubscribe") s.unsubscribed = (s.unsubscribed || 0) + 1;
    });
    if (cls.label === "interested" && !lead.countedInterested) { lead.countedInterested = true; await saveLead(lead); }
    if (["interested", "question"].includes(cls.label) && outSettings?.alertOnInterested !== false) {
      const who = reply.company || reply.leadName || reply.from;
      const title = cls.label === "interested" ? `Interested reply: ${who}` : `Question from ${who}`;
      const text = `${c.name}: ${fresh.replace(/\s+/g, " ").slice(0, 140)}`;
      await alert(title, text, `out-reply-${key}`, siteUrl, `#/email-replies?id=${encodeURIComponent(key)}`);
    }
  }
  log.push({ reply: m.from, label: cls.label, campaign: c.name });
  return reply;
}

async function checkInbox(ib, { siteUrl, now, outSettings, log }) {
  const st = ib._state;
  if (ib.paused || st.loginError) return;
  try {
    const r = await fetchNew(ib, { lastUid: st.lastUid || 0, uidValidity: st.uidValidity || null, max: 40 });
    for (const m of r.messages) {
      try { await handleIncoming(m, ib, { siteUrl, now, outSettings, log }); } catch (e) { log.push({ error: `Reading a reply failed: ${errMessage(e)}`, inbox: ib.email }); }
    }
    st.lastUid = r.lastUid;
    st.uidValidity = r.uidValidity;
    st.lastCheckedAt = now.toISOString();
    st.readError = null;
  } catch (e) {
    const kind = smtpKind(e);
    st.readError = { at: now.toISOString(), kind, text: errMessage(e).slice(0, 300) };
    if (kind === "login") {
      st.loginError = { at: now.toISOString(), text: errMessage(e).slice(0, 300) };
      await alert(`Email inbox ${ib.email} can't log in`, "Google refused the app password. Open Email → Inboxes and paste a new app password.", `out-login-${ib.id}-${istDateKey(now)}`, siteUrl, "#/email-inboxes");
    }
    log.push({ error: `Checking ${ib.email} failed: ${errMessage(e).slice(0, 160)}` });
  }
  await saveInboxState(st);
}

// ---------- daily summary ----------
export async function buildSummary(now = new Date()) {
  const { listReplies } = await import("./data.mjs");
  const dk = istDateKey(now);
  const camps = await listCampaigns();
  const rows = [];
  for (const c of camps) {
    const s = await getStats(c.id);
    if (c.status !== "active" && !s.days?.[dk]) continue;
    rows.push({ name: c.name, brand: c.brand, sentToday: s.days?.[dk] || 0, sent: s.sent || 0, replied: s.replied || 0, interested: s.interested || 0, bounced: s.bounced || 0, status: c.status });
  }
  const since = now.getTime() - DAY;
  const replies = (await listReplies({ limit: 200 })).filter((r) => new Date(r.seenAt || r.at).getTime() >= since && r.label !== "bounce");
  const byLabel = {};
  for (const r of replies) byLabel[r.label] = (byLabel[r.label] || 0) + 1;
  const hot = replies.filter((r) => ["interested", "question"].includes(r.label));
  const open = (await listReplies({ limit: 300 })).filter((r) => !r.handled && ["interested", "question", "not_now", "other"].includes(r.label)).length;
  return { date: dk, rows, replies: replies.length, byLabel, hot, open };
}

export function summaryEmail(sum, siteUrl) {
  const lines = [`Email outreach summary for ${sum.date}`, ""];
  for (const r of sum.rows) lines.push(`${r.name}${r.brand ? ` (${r.brand})` : ""}: ${r.sentToday} sent today · ${r.sent} sent in total · ${r.replied} replies · ${r.interested} interested · ${r.bounced} bounced`);
  if (!sum.rows.length) lines.push("No campaign is running.");
  lines.push("", `Replies in the last 24 hours: ${sum.replies}${sum.replies ? ` (${Object.entries(sum.byLabel).map(([k, v]) => `${v} ${LABEL_TEXT[k] || k}`).join(", ")})` : ""}`);
  if (sum.hot.length) {
    lines.push("", "People to answer:");
    for (const r of sum.hot.slice(0, 15)) lines.push(`• ${r.company || r.leadName || r.from} <${r.from}> — ${LABEL_TEXT[r.label]}: ${r.fresh.replace(/\s+/g, " ").slice(0, 160)}`);
  }
  lines.push("", `Waiting for your answer in Social HQ: ${sum.open}`, `${siteUrl}/#/email-replies`);
  const text = lines.join("\n");
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2430">${text.split("\n").map((l) => (l ? escHtml(l) : "&nbsp;")).join("<br>")}</div>`;
  return { subject: `Email outreach: ${sum.hot.length} to answer · ${sum.rows.reduce((a, r) => a + r.sentToday, 0)} sent today`, text, html };
}

async function maybeSummary({ siteUrl, now, inboxes, outSettings, log }) {
  if (!outSettings.summaryOn) return;
  const ip = istParts(now);
  if (ip.h < outSettings.summaryHour) return;
  const dk = istDateKey(now);
  const last = await getJSON("out/summary-sent");
  if (last?.date === dk) return;
  await setJSON("out/summary-sent", { date: dk, at: now.toISOString() });
  const sum = await buildSummary(now);
  if (!sum.rows.length && !sum.replies) return;
  const mail = summaryEmail(sum, siteUrl);
  await pushAll({ title: mail.subject, body: sum.hot.slice(0, 3).map((r) => r.company || r.from).join(", ") || "Open Social HQ for details", url: "/#/email-replies", tag: "out-summary" }).catch(() => {});
  const from = inboxes.find((i) => !i.paused && !i._state.loginError);
  if (from && outSettings.summaryTo) {
    try {
      await sendMail(from, { to: outSettings.summaryTo, subject: mail.subject, text: mail.text, html: mail.html, messageId: newMessageId(from) });
      log.push({ summary: outSettings.summaryTo });
    } catch (e) {
      log.push({ error: `Summary email failed: ${errMessage(e)}` });
    }
  }
}

// ---------- the timer ----------
export async function runOutreach(siteUrl, now = new Date()) {
  const inboxesAll = await listInboxes();
  if (!inboxesAll.length) return { skipped: "no inboxes" };
  if (!(await takeLock(now))) return { skipped: "another run is busy" };
  const log = [];
  try {
    const outSettings = await getOutSettings({ withSecrets: true });
    for (const ib of inboxesAll) {
      ib._state = freshState(ib._state || { id: ib.id }, now);
      await checkInbox(ib, { siteUrl, now, outSettings, log });
    }
    await sendDue({ siteUrl, now, inboxes: inboxesAll, log });
    await maybeSummary({ siteUrl, now, inboxes: inboxesAll, outSettings, log });
  } catch (e) {
    log.push({ error: errMessage(e) });
    console.error("Email timer error", e);
  } finally {
    const prev = (await getJSON(K.run)) || {};
    const recent = [...log.map((x) => ({ at: now.toISOString(), ...x })), ...(prev.recent || [])].slice(0, 80);
    await setJSON(K.run, { at: now.toISOString(), did: log.length, recent });
    await dropLock();
  }
  return { log };
}

// ---------- tests and replies from the screens ----------
export async function sendTest({ campId, stepIndex = 0, to, inboxId, siteUrl, sample = {} }) {
  const c = await getCampaign(campId);
  const step = c.steps[stepIndex];
  if (!step) throw new HttpError(400, "That email isn't in the campaign.");
  const ibId = inboxId || c.inboxIds[0];
  if (!ibId) throw new HttpError(400, "Pick at least one inbox for this campaign first.");
  const inbox = await getInbox(ibId);
  const addr = normEmail(to);
  if (!EMAIL_RE.test(addr)) throw new HttpError(400, "Enter the email address to send the test to.");
  const lead = { id: "test", email: addr, first_name: "Pratham", company: "Test Company", country: "India", ...normaliseLead(sample) };
  lead.email = addr;
  const msg = emailFor(c, { ...lead, sent: stepIndex > 0 ? [{ subject: emailFor(c, lead, 0, inbox, siteUrl).subject }] : [] }, stepIndex, inbox, siteUrl);
  await sendMail(inbox, { to: addr, subject: `[Test] ${msg.subject}`, text: msg.text, html: msg.html, messageId: newMessageId(inbox) });
  return { ok: true, from: inbox.email, subject: msg.subject };
}

export async function sendReplyTo(reply, text) {
  const body = String(text || "").trim();
  if (!body) throw new HttpError(400, "Write your reply first.");
  const inbox = await getInbox(reply.inboxId);
  const subject = /^re:/i.test(reply.subject) ? reply.subject : `Re: ${reply.subject || ""}`.trim();
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#1f2430">${escHtml(body).split(/\n{2,}/).map((p) => `<p style="margin:0 0 14px 0">${p.replace(/\n/g, "<br>")}</p>`).join("")}</div>`;
  const quoted = `${body}\n\nOn ${new Date(reply.at).toUTCString()}, ${reply.fromName || reply.from} <${reply.from}> wrote:\n${String(reply.fresh || "").split("\n").map((l) => `> ${l}`).join("\n")}`;
  const r = await sendMail(inbox, {
    to: reply.from,
    toName: reply.fromName || undefined,
    subject,
    text: quoted,
    html,
    messageId: newMessageId(inbox),
    inReplyTo: reply.messageId || undefined,
    references: [...(reply.references || []), reply.messageId].filter(Boolean),
  });
  reply.answers = [...(reply.answers || []), { at: new Date().toISOString(), text: body.slice(0, 4000) }];
  reply.handled = true;
  await saveReply(reply);
  return { ok: true, messageId: r?.messageId };
}

// When a campaign is switched on, people waiting to start get going (paced by the timer).
export async function activateCampaign(c) {
  if (!c.inboxIds?.length) throw new HttpError(400, "Pick at least one inbox for this campaign first.");
  if (!c.steps?.length || !c.steps[0].body.trim()) throw new HttpError(400, "Write the first email before starting.");
  const missingSubject = c.steps[0].subject.trim() === "";
  if (missingSubject) throw new HttpError(400, "The first email needs a subject.");
  c.status = "active";
  c.startedAt = c.startedAt || new Date().toISOString();
  return await saveCampaign(c);
}
