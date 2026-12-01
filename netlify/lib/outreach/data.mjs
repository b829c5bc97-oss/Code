// Email outreach: storage of inboxes, campaigns, leads, replies and the do-not-email list.
// Everything lives in the same key/value store as the rest of Social HQ, under "out/".
//   out/inbox/<id>        inbox settings (app password encrypted)
//   out/istate/<id>       inbox counters and health (written by the timer only)
//   out/camp/<id>         campaign settings and emails (written by the screens / Claude)
//   out/stats/<id>        campaign numbers (written by the timer only)
//   out/lead/<camp>/<id>  one person in a campaign
//   out/due/<camp>        { leadId: [nextAtMs, step] } for people still in the sequence
//   out/lidx/<camp>       { email: leadId } to stop duplicates
//   out/msg/<hash>        sent Message-ID -> { c, l, i } so replies find their lead
//   out/addr/<hash>       email address -> { c, l } (fallback when a reply has no references)
//   out/reply/<sortkey>   one reply (newest first by key)
//   out/suppress          do-not-email list { emails: {}, domains: {} }
//   out/settings          AI key (encrypted), daily summary
//   out/run               last timer run

import crypto from "node:crypto";
import { getJSON, setJSON, del, listKeys, getMany } from "../store.mjs";
import { encrypt, decrypt, randomId } from "../crypto.mjs";
import { HttpError, clean } from "../util.mjs";

export const K = {
  inbox: (id) => `out/inbox/${id}`,
  istate: (id) => `out/istate/${id}`,
  camp: (id) => `out/camp/${id}`,
  stats: (id) => `out/stats/${id}`,
  lead: (c, l) => `out/lead/${c}/${l}`,
  due: (c) => `out/due/${c}`,
  lidx: (c) => `out/lidx/${c}`,
  msg: (h) => `out/msg/${h}`,
  addr: (h) => `out/addr/${h}`,
  reply: (k) => `out/reply/${k}`,
  suppress: "out/suppress",
  settings: "out/settings",
  run: "out/run",
  lock: "out/lock",
  mx: "out/mx",
};

export const hash = (s) => crypto.createHash("sha256").update(String(s || "").trim().toLowerCase()).digest("hex").slice(0, 32);
export const normEmail = (e) => String(e || "").trim().toLowerCase().replace(/^mailto:/, "");
export const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
export const domainOf = (e) => normEmail(e).split("@")[1] || "";

// ---------- inboxes ----------
export const GMAIL = { smtpHost: "smtp.gmail.com", smtpPort: 465, imapHost: "imap.gmail.com", imapPort: 993 };

export function publicInbox(i, st = {}) {
  if (!i) return null;
  const { appPassword, ...rest } = i;
  return { ...rest, hasPassword: !!appPassword, state: st || {} };
}

export async function listInboxes() {
  const keys = await listKeys("out/inbox/");
  const list = (await getMany(keys)).filter(Boolean);
  const states = await getMany(list.map((i) => K.istate(i.id)));
  const byId = Object.fromEntries(states.filter(Boolean).map((s) => [s.id, s]));
  return list.map((i) => ({ ...i, _state: byId[i.id] || { id: i.id } })).sort((a, b) => (a.createdAt || "").localeCompare(b.createdAt || ""));
}

export async function getInbox(id) {
  const i = await getJSON(K.inbox(id));
  if (!i) throw new HttpError(404, "That inbox isn't connected.");
  return i;
}

export function inboxPassword(i) {
  return decrypt(i.appPassword);
}

export async function saveInbox(i) {
  i.updatedAt = new Date().toISOString();
  await setJSON(K.inbox(i.id), i);
  return i;
}

export async function getInboxState(id) {
  return (await getJSON(K.istate(id))) || { id };
}

export async function saveInboxState(st) {
  await setJSON(K.istate(st.id), st);
  return st;
}

export function newInbox(b) {
  const email = normEmail(b.email);
  if (!EMAIL_RE.test(email)) throw new HttpError(400, "That doesn't look like an email address.");
  const pw = String(b.appPassword || "").replace(/\s+/g, "");
  if (pw.length < 8) throw new HttpError(400, "Paste the 16-letter app password from Google.");
  return {
    id: randomId(9),
    email,
    fromName: clean(b.fromName, 80) || email,
    brand: clean(b.brand, 40) || "",
    provider: "gmail",
    ...GMAIL,
    appPassword: encrypt(pw),
    dailyLimit: clampInt(b.dailyLimit, 1, 400, 20),
    rampStart: clampInt(b.rampStart, 1, 100, 5),
    rampStep: clampInt(b.rampStep, 0, 50, 2),
    rampOn: b.rampOn !== false,
    rampFrom: new Date().toISOString(),
    signature: String(b.signature || "").slice(0, 2000),
    paused: false,
    createdAt: new Date().toISOString(),
  };
}

export function applyInboxPatch(i, b) {
  if (b.fromName !== undefined) i.fromName = clean(b.fromName, 80) || i.email;
  if (b.brand !== undefined) i.brand = clean(b.brand, 40);
  if (b.dailyLimit !== undefined) i.dailyLimit = clampInt(b.dailyLimit, 1, 400, i.dailyLimit);
  if (b.rampStart !== undefined) i.rampStart = clampInt(b.rampStart, 1, 100, i.rampStart);
  if (b.rampStep !== undefined) i.rampStep = clampInt(b.rampStep, 0, 50, i.rampStep);
  if (b.rampOn !== undefined) i.rampOn = !!b.rampOn;
  if (b.restartRamp) i.rampFrom = new Date().toISOString();
  if (b.signature !== undefined) i.signature = String(b.signature || "").slice(0, 2000);
  if (b.paused !== undefined) i.paused = !!b.paused;
  if (b.appPassword) {
    const pw = String(b.appPassword).replace(/\s+/g, "");
    if (pw.length < 8) throw new HttpError(400, "Paste the 16-letter app password from Google.");
    i.appPassword = encrypt(pw);
  }
  return i;
}

export function clampInt(v, lo, hi, dflt) {
  const n = parseInt(v, 10);
  if (isNaN(n)) return dflt;
  return Math.max(lo, Math.min(hi, n));
}

// ---------- campaigns ----------
export const DESIGNS = ["plain", "product"];
export const LABELS = ["interested", "question", "not_now", "not_interested", "unsubscribe", "ooo", "bounce", "other"];
export const LABEL_TEXT = {
  interested: "Interested", question: "Question", not_now: "Not now", not_interested: "Not interested",
  unsubscribe: "Unsubscribe", ooo: "Out of office", bounce: "Bounced", other: "Other",
};

function cleanProduct(p = {}) {
  return {
    image: String(p.image || "").trim().slice(0, 600),
    name: clean(p.name, 80) || "",
    text: String(p.text || "").slice(0, 300),
    link: String(p.link || "").trim().slice(0, 400),
  };
}

export function cleanStep(s = {}, i = 0) {
  const products = Array.isArray(s.products) ? s.products.slice(0, 4).map(cleanProduct).filter((p) => p.image || p.name) : [];
  return {
    subject: String(s.subject || "").slice(0, 200),
    body: String(s.body || "").slice(0, 8000),
    delayDays: i === 0 ? 0 : clampInt(s.delayDays ?? s.delay_days, 1, 60, 3),
    design: DESIGNS.includes(s.design) ? s.design : "plain",
    products,
    headline: String(s.headline || "").slice(0, 120),
    ctaText: clean(s.ctaText ?? s.cta_text, 40) || "",
    ctaUrl: String(s.ctaUrl ?? s.cta_url ?? "").trim().slice(0, 400),
    logo: String(s.logo || "").trim().slice(0, 600),
    color: /^#[0-9a-f]{6}$/i.test(s.color || "") ? s.color : "",
  };
}

const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7];
export function cleanCampaignFields(c, b) {
  if (b.name !== undefined) c.name = clean(b.name, 100) || "Untitled campaign";
  if (b.brand !== undefined) c.brand = clean(b.brand, 40) || "";
  if (b.inboxIds !== undefined) c.inboxIds = (Array.isArray(b.inboxIds) ? b.inboxIds : []).map(String).slice(0, 20);
  if (b.steps !== undefined) {
    const steps = (Array.isArray(b.steps) ? b.steps : []).slice(0, 8).map(cleanStep);
    if (!steps.length) throw new HttpError(400, "A campaign needs at least one email.");
    c.steps = steps;
  }
  if (b.timezone !== undefined) {
    const tz = String(b.timezone || "Asia/Kolkata");
    try { new Intl.DateTimeFormat("en-GB", { timeZone: tz }); } catch (_) { throw new HttpError(400, `“${tz}” isn't a time zone I know.`); }
    c.timezone = tz;
  }
  if (b.days !== undefined) c.days = (Array.isArray(b.days) ? b.days : []).map(Number).filter((d) => WEEKDAYS.includes(d));
  if (b.startHour !== undefined) c.startHour = clampInt(b.startHour, 0, 23, 10);
  if (b.endHour !== undefined) c.endHour = clampInt(b.endHour, 1, 24, 17);
  if (b.dailyCap !== undefined) c.dailyCap = clampInt(b.dailyCap, 0, 2000, 0);
  if (b.unsubHeader !== undefined) c.unsubHeader = !!b.unsubHeader;
  if (b.optOutLine !== undefined) c.optOutLine = String(b.optOutLine || "").slice(0, 300);
  if (b.trackClicks !== undefined) c.trackClicks = !!b.trackClicks;
  if (b.skipOtherCampaigns !== undefined) c.skipOtherCampaigns = !!b.skipOtherCampaigns;
  if (b.notes !== undefined) c.notes = String(b.notes || "").slice(0, 2000);
  return c;
}

export const DEFAULT_OPTOUT = "If this isn't relevant for you, just reply \"no thanks\" and I won't email again.";

export function newCampaign(b = {}) {
  const c = {
    id: randomId(9),
    name: "Untitled campaign",
    brand: "",
    inboxIds: [],
    steps: [cleanStep({ subject: "", body: "Hi {{first_name|there}},\n\n" }, 0)],
    timezone: "Asia/Kolkata",
    days: [1, 2, 3, 4, 5],
    startHour: 10,
    endHour: 17,
    dailyCap: 0,
    unsubHeader: true,
    optOutLine: DEFAULT_OPTOUT,
    trackClicks: false,
    skipOtherCampaigns: true,
    status: "draft",
    createdAt: new Date().toISOString(),
  };
  return cleanCampaignFields(c, b);
}

export async function listCampaigns() {
  const keys = await listKeys("out/camp/");
  const list = (await getMany(keys)).filter(Boolean);
  return list.sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
}

export async function getCampaign(id) {
  const c = await getJSON(K.camp(id));
  if (!c) throw new HttpError(404, "Campaign not found.");
  return c;
}

export async function saveCampaign(c) {
  c.updatedAt = new Date().toISOString();
  await setJSON(K.camp(c.id), c);
  return c;
}

export async function getStats(id) {
  return (await getJSON(K.stats(id))) || { id, sent: 0, replied: 0, interested: 0, bounced: 0, unsubscribed: 0, clicked: 0, steps: {}, days: {} };
}

export async function saveStats(s) {
  await setJSON(K.stats(s.id), s);
}

// ---------- leads ----------
const FIELD_ALIASES = {
  email: ["email", "e-mail", "email address", "mail", "email_address", "work email"],
  first_name: ["first_name", "first name", "firstname", "first", "given name", "contact first name"],
  last_name: ["last_name", "last name", "lastname", "surname", "family name"],
  name: ["name", "full name", "full_name", "contact name", "contact"],
  company: ["company", "company name", "company_name", "organisation", "organization", "business", "firm", "account name"],
  title: ["title", "job title", "designation", "position", "role"],
  country: ["country", "country name"],
  city: ["city", "town", "location"],
  website: ["website", "site", "url", "web", "domain", "company website"],
  phone: ["phone", "mobile", "phone number", "whatsapp", "contact number"],
};
const ALIAS = {};
for (const [k, list] of Object.entries(FIELD_ALIASES)) for (const a of list) ALIAS[a] = k;

export function normaliseLead(row = {}) {
  const out = { vars: {} };
  for (const [rawKey, rawVal] of Object.entries(row || {})) {
    if (rawVal === undefined || rawVal === null) continue;
    const val = String(rawVal).trim().slice(0, 300);
    if (!val) continue;
    const key = String(rawKey).trim().toLowerCase();
    const std = ALIAS[key] || ALIAS[key.replace(/_/g, " ")];
    if (std) out[std] = std === "email" ? normEmail(val) : val;
    else if (key !== "vars") out.vars[key.replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 40)] = val;
  }
  if (row?.vars && typeof row.vars === "object") for (const [k, v] of Object.entries(row.vars)) out.vars[String(k).toLowerCase().slice(0, 40)] = String(v).slice(0, 300);
  if (!out.first_name && out.name) out.first_name = out.name.split(/\s+/)[0];
  if (out.first_name) out.first_name = out.first_name.charAt(0).toUpperCase() + out.first_name.slice(1);
  return out;
}

export async function getLead(c, l) {
  return await getJSON(K.lead(c, l));
}

export async function saveLead(lead) {
  await setJSON(K.lead(lead.campaignId, lead.id), lead);
  return lead;
}

export async function listLeads(campId) {
  const keys = await listKeys(`out/lead/${campId}/`);
  return (await getMany(keys)).filter(Boolean);
}

export async function getDue(campId) {
  return (await getJSON(K.due(campId))) || {};
}
export async function saveDue(campId, due) {
  await setJSON(K.due(campId), due);
}
export async function getLidx(campId) {
  return (await getJSON(K.lidx(campId))) || {};
}

// ---------- do-not-email list ----------
export async function getSuppress() {
  const s = (await getJSON(K.suppress)) || {};
  return { emails: s.emails || {}, domains: s.domains || {} };
}
export async function suppress(emailsOrDomains, reason = "manual") {
  const s = await getSuppress();
  let n = 0;
  for (const raw of [].concat(emailsOrDomains || [])) {
    const v = normEmail(raw).replace(/^@/, "");
    if (!v) continue;
    if (v.includes("@")) {
      if (!EMAIL_RE.test(v)) continue;
      if (!s.emails[v]) n++;
      s.emails[v] = { reason, at: new Date().toISOString() };
    } else if (/^[a-z0-9.-]+\.[a-z]{2,}$/.test(v)) {
      if (!s.domains[v]) n++;
      s.domains[v] = { reason, at: new Date().toISOString() };
    }
  }
  await setJSON(K.suppress, s);
  return n;
}
export async function unsuppress(v) {
  const s = await getSuppress();
  const k = normEmail(v).replace(/^@/, "");
  delete s.emails[k];
  delete s.domains[k];
  await setJSON(K.suppress, s);
}
export function isSuppressed(s, email) {
  const e = normEmail(email);
  return !!(s.emails[e] || s.domains[domainOf(e)]);
}

// ---------- settings ----------
export async function getOutSettings({ withSecrets = false } = {}) {
  const r = (await getJSON(K.settings)) || {};
  const out = {
    summaryOn: r.summaryOn !== false,
    summaryTo: r.summaryTo || "prathambansal15398@gmail.com",
    summaryHour: Number.isInteger(r.summaryHour) ? r.summaryHour : 21,
    alertOnInterested: r.alertOnInterested !== false,
    aiModel: r.aiModel || "claude-haiku-5-5",
    hasAiKey: !!r.aiKey,
  };
  if (withSecrets) out.aiKey = r.aiKey ? decrypt(r.aiKey) : "";
  return out;
}
export async function updateOutSettings(b = {}) {
  const r = (await getJSON(K.settings)) || {};
  if (b.summaryOn !== undefined) r.summaryOn = !!b.summaryOn;
  if (b.summaryTo !== undefined) {
    const e = normEmail(b.summaryTo);
    if (e && !EMAIL_RE.test(e)) throw new HttpError(400, "The summary email address doesn't look right.");
    r.summaryTo = e;
  }
  if (b.summaryHour !== undefined) r.summaryHour = clampInt(b.summaryHour, 0, 23, 21);
  if (b.alertOnInterested !== undefined) r.alertOnInterested = !!b.alertOnInterested;
  if (b.aiModel !== undefined) r.aiModel = clean(b.aiModel, 60) || "claude-haiku-5-5";
  if (b.aiKey !== undefined) r.aiKey = b.aiKey ? encrypt(String(b.aiKey).trim()) : null;
  await setJSON(K.settings, r);
  return await getOutSettings();
}

// ---------- replies ----------
export function replySortKey(date = new Date()) {
  return `${String(9999999999999 - new Date(date).getTime()).padStart(13, "0")}-${randomId(4)}`;
}
export async function listReplies({ limit = 200 } = {}) {
  const keys = (await listKeys("out/reply/")).slice(0, Math.min(limit, 1000));
  return (await getMany(keys)).filter(Boolean);
}
export async function getReply(key) {
  const r = await getJSON(K.reply(key));
  if (!r) throw new HttpError(404, "Reply not found.");
  return r;
}
export async function saveReply(r) {
  await setJSON(K.reply(r.key), r);
  return r;
}

export { del, randomId };
