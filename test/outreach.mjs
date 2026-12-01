// Email outreach: connect inboxes, campaigns, sending pace, follow-ups in the same thread,
// replies and bounces stop the sequence, unsubscribe links, summary, Claude tools. Mail is faked.
// Run: HQ_LOCAL=1 MASTER_KEY=... SETUP_CODE=123456 node test/outreach.mjs

import assert from "node:assert/strict";
import { handle } from "../netlify/functions/api.mjs";
import { _setMailImpl } from "../netlify/lib/outreach/mail.mjs";
import { _setMxImpl, runOutreach, limitToday, gapMinutes, inWindow, handleIncoming, buildSummary, summaryEmail } from "../netlify/lib/outreach/engine.mjs";
import { _setAiImpl, ruleLabel } from "../netlify/lib/outreach/classify.mjs";
import { buildEmail, fillVars, spin } from "../netlify/lib/outreach/template.mjs";
import { getLead, getDue, listInboxes, getSuppress, getStats } from "../netlify/lib/outreach/data.mjs";
import { callTool, TOOLS } from "../netlify/lib/mcp-tools.mjs";
import { freshPart } from "../netlify/lib/outreach/mail.mjs";

const BASE = "https://hq.test";
let cookie = "";
async function api(method, path, body, { raw = false, headers = {} } = {}) {
  const init = { method, headers: { cookie, ...headers } };
  if (body !== undefined) {
    if (body instanceof Uint8Array || Buffer.isBuffer(body)) init.body = body;
    else { init.body = JSON.stringify(body); init.headers["content-type"] = "application/json"; }
  }
  const res = await handle(new Request(BASE + path, init), { site: { url: BASE } });
  const sc = res.headers.get("set-cookie");
  if (sc) cookie = sc.split(";")[0];
  if (raw) return res;
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

// ---------- fake Gmail ----------
const sent = [];
const mailboxes = {}; // email -> [messages]
let uidSeq = 100;
let failNext = null;
_setMailImpl({
  verifyLogin: async (ib) => {
    if (ib.email.startsWith("bad")) throw new Error("535-5.7.8 Username and Password not accepted");
    return { uidNext: 101, uidValidity: "1" };
  },
  sendMail: async (ib, msg) => {
    if (failNext) { const e = failNext; failNext = null; throw e; }
    sent.push({ from: ib.email, ...msg });
    return { messageId: msg.messageId };
  },
  fetchNew: async (ib, { lastUid }) => {
    const list = (mailboxes[ib.email] || []).filter((m) => m.uid > lastUid);
    return { messages: list, lastUid: list.reduce((a, m) => Math.max(a, m.uid), lastUid), uidValidity: "1" };
  },
});
const deliver = (to, m) => { (mailboxes[to] ||= []).push({ uid: ++uidSeq, date: new Date().toISOString(), references: [], failedRecipients: [], autoSubmitted: "", precedence: "", ...m }); };
_setMxImpl(async (d) => d !== "deadcompany.example");

// ---------- pure helpers ----------
assert.equal(fillVars("Hi {{first_name|there}} at {{company}}", { company: "Acme" }), "Hi there at Acme");
assert.equal(fillVars("Hi {{ First Name | there }}", { first_name: "Asha" }), "Hi Asha");
assert.ok(["Hi", "Hello"].includes(spin("{Hi|Hello}", () => 0.6)));
assert.equal(limitToday({ rampOn: true, rampStart: 5, rampStep: 2, dailyLimit: 20, rampFrom: new Date(Date.now() - 3 * 86400000).toISOString() }), 11);
assert.equal(limitToday({ rampOn: true, rampStart: 5, rampStep: 2, dailyLimit: 20, rampFrom: new Date(Date.now() - 30 * 86400000).toISOString() }), 20);
assert.ok(gapMinutes(20, () => 0.5) >= 20 && gapMinutes(20, () => 0.5) <= 28);
assert.equal(inWindow({ timezone: "Asia/Kolkata", days: [1, 2, 3, 4, 5, 6, 7], startHour: 0, endHour: 24 }), true);
assert.equal(ruleLabel({ subject: "Re: lifts", text: "Please send the price list and catalogue" }, "Please send the price list and catalogue").label, "interested");
assert.equal(ruleLabel({ subject: "Re: lifts" }, "Not interested, thanks").label, "not_interested");
assert.equal(ruleLabel({ subject: "Automatic reply: away" }, "I am out of office").label, "ooo");
assert.equal(ruleLabel({ subject: "Re: x" }, "Please remove me from your list").label, "unsubscribe");
assert.equal(ruleLabel({ from: "mailer-daemon@googlemail.com", subject: "Delivery Status Notification (Failure)" }, "").label, "bounce");
assert.equal(freshPart("Yes send it\n\nOn Mon, 1 Dec 2026 at 10:00, Pratham <a@b.com> wrote:\n> old text"), "Yes send it");
const plain = buildEmail({ subject: "Hi {{first_name}}", body: "Hello {{first_name|there}}", design: "plain" }, { email: "x@y.com", first_name: "Ravi" }, { campaignId: "c", leadId: "l", stepIndex: 0, inbox: { signature: "Pratham\nLIFTLINE" }, optOutLine: "Reply no thanks" });
assert.equal(plain.subject, "Hi Ravi");
assert.ok(plain.text.includes("Hello Ravi") && plain.text.includes("LIFTLINE") && plain.text.includes("Reply no thanks"));
assert.ok(!plain.html.includes("<img"));
const prod = buildEmail({ subject: "", body: "Our range", design: "product", products: [{ image: "https://x/a.jpg", name: "Mini Pro", text: "300 kg portable lifter", link: "https://liftline.in" }], ctaText: "Get a quote", ctaUrl: "https://liftline.in" }, { email: "x@y.com" }, { campaignId: "c", leadId: "l", stepIndex: 1, inbox: {}, firstSubject: "Material lifts" });
assert.equal(prod.subject, "Re: Material lifts");
assert.ok(prod.html.includes("<img") && prod.html.includes("Get a quote") && prod.text.includes("Mini Pro"));
console.log("✓ email text: names, random words, ramp-up, pacing, reply sorting, plain and product designs");

// ---------- log in ----------
let r = await api("POST", "/api/auth/setup", { code: "123456", password: "test-password-1" });
assert.equal(r.status, 200, JSON.stringify(r.data));

// ---------- inboxes ----------
r = await api("POST", "/api/out/inboxes", { email: "bad@gmail.com", appPassword: "abcd efgh ijkl mnop" });
assert.equal(r.status, 400);
assert.match(r.data.error, /didn't accept/);
r = await api("POST", "/api/out/inboxes", { email: "info.liftline@gmail.com", fromName: "Pratham | LIFTLINE", brand: "LIFTLINE", appPassword: "abcd efgh ijkl mnop", dailyLimit: 20, signature: "Pratham Bansal\nFounder, LIFTLINE" });
assert.equal(r.status, 200, JSON.stringify(r.data));
const ibLift = r.data.inbox;
assert.equal(ibLift.hasPassword, true);
assert.equal(ibLift.appPassword, undefined, "app password never goes back to the browser");
assert.equal(ibLift.limitToday, 5, "starts slow");
r = await api("POST", "/api/out/inboxes", { email: "coinwisekids@gmail.com", fromName: "Coinwise Kids", brand: "Coinwise Kids", appPassword: "zzzz yyyy xxxx wwww", rampOn: false, dailyLimit: 3 });
const ibCoin = r.data.inbox;
r = await api("POST", "/api/out/inboxes", { email: "info.liftline@gmail.com", appPassword: "abcd efgh ijkl mnop" });
assert.equal(r.status, 400, "no duplicate inbox");
console.log("✓ inboxes: Google login checked before saving, password hidden, slow start");

// ---------- campaign ----------
r = await api("POST", "/api/out/campaigns", {
  name: "LIFTLINE distributors · Middle East", brand: "LIFTLINE", inboxIds: [ibLift.id], timezone: "Asia/Dubai", days: [1, 2, 3, 4, 5, 6, 7], startHour: 0, endHour: 24,
  steps: [
    { subject: "Material lifts for {{company|your warehouse}}", body: "Hi {{first_name|there}},\n\nWe make compact electric lifts.\n\nOpen to a quick chat?" },
    { subject: "", body: "Hi {{first_name|there}}, sharing our range.", delayDays: 3, design: "product", products: [{ image: "https://liftline.in/a.jpg", name: "Mini Pro", text: "300 kg" }], ctaText: "Get a quote", ctaUrl: "https://liftline.in" },
  ],
});
assert.equal(r.status, 200);
const camp = r.data.campaign;
r = await api("POST", `/api/out/campaigns/${camp.id}/leads`, { leads: [
  { Email: "Ahmed@GulfLogistics.ae", "First Name": "ahmed", Company: "Gulf Logistics LLC", Country: "UAE", City: "Dubai" },
  { email: "sara@desertwarehousing.ae", first_name: "Sara", company: "Desert Warehousing", vertical: "3PL" },
  { email: "ahmed@gulflogistics.ae" },
  { email: "not-an-email" },
  { email: "boss@deadcompany.example" },
] });
assert.equal(r.status, 200);
assert.deepEqual([r.data.added, r.data.duplicates, r.data.invalid, r.data.noMailServer], [2, 1, 1, 1]);

// can't start without leads? fine; can't start without subject
r = await api("PUT", `/api/out/campaigns/${camp.id}`, { steps: [{ subject: "", body: "x" }] });
r = await api("POST", `/api/out/campaigns/${camp.id}/status`, { status: "active" });
assert.equal(r.status, 400, "needs a subject");
r = await api("PUT", `/api/out/campaigns/${camp.id}`, { steps: camp.steps });
r = await api("POST", `/api/out/campaigns/${camp.id}/preview`, { step: 1 });
assert.equal(r.data.subject, "Re: Material lifts for Sample Logistics");
r = await api("POST", `/api/out/campaigns/${camp.id}/test`, { step: 0, to: "prathambansal15398@gmail.com" });
assert.equal(r.status, 200);
assert.equal(sent.at(-1).subject, "[Test] Material lifts for Test Company");
sent.length = 0;
r = await api("POST", `/api/out/campaigns/${camp.id}/status`, { status: "active" });
assert.equal(r.status, 200, JSON.stringify(r.data));
console.log("✓ campaigns: lead import cleans names, skips duplicates, bad and dead addresses; preview and test send");

// ---------- the timer sends slowly ----------
let t0 = new Date();
await runOutreach(BASE, t0);
assert.equal(sent.length, 1, "one email per inbox per run");
const first = sent[0];
assert.equal(first.from, "info.liftline@gmail.com");
assert.ok(first.headers["List-Unsubscribe"].includes("/api/out/u/"));
assert.match(first.text, /Founder, LIFTLINE/);
await runOutreach(BASE, new Date(t0.getTime() + 60000));
assert.equal(sent.length, 1, "waits the gap before the next one");
await runOutreach(BASE, new Date(t0.getTime() + 60 * 60000));
assert.equal(sent.length, 2, "second person after the gap");
const ahmedEmail = sent.find((m) => m.to === "ahmed@gulflogistics.ae");
assert.equal(ahmedEmail.subject, "Material lifts for Gulf Logistics", "company name tidied (LLC dropped)");
assert.match(ahmedEmail.text, /Hi Ahmed,/);
console.log("✓ timer: one email per inbox per run, waits between sends, signature and unsubscribe header");

// ---------- follow-up in the same thread, 3 days later ----------
const t3 = new Date(t0.getTime() + 3 * 86400000 + 2 * 3600000);
await runOutreach(BASE, t3);
const fu = sent.slice(2)[0];
assert.ok(fu, "follow-up sent");
assert.match(fu.subject, /^Re: Material lifts/);
const prevId = sent.find((m) => m.to === fu.to && !/^Re:/.test(m.subject)).messageId;
assert.equal(fu.inReplyTo, prevId, "follow-up threads under the first email");
assert.ok(fu.html.includes("Mini Pro"));
console.log("✓ follow-ups: wait the set days, same thread, product design");

// ---------- replies ----------
const sara = sent.find((m) => m.to === "sara@desertwarehousing.ae");
deliver("info.liftline@gmail.com", { from: "sara@desertwarehousing.ae", fromName: "Sara K", subject: `Re: ${sara.subject}`, inReplyTo: sara.messageId, references: [sara.messageId], text: "Yes please send me the price list and brochure.\n\nOn Mon wrote:\n> Hi Sara" });
const t4 = new Date(t3.getTime() + 5 * 60000);
await runOutreach(BASE, t4);
r = await api("GET", "/api/out/replies");
assert.equal(r.data.replies.length, 1);
const rep = r.data.replies[0];
assert.equal(rep.label, "interested");
assert.equal(rep.fresh, "Yes please send me the price list and brochure.");
const lid = (await api("GET", `/api/out/campaigns/${camp.id}`)).data.leads.find((l) => l.email === "sara@desertwarehousing.ae");
assert.equal(lid.status, "replied", "sequence stops after a reply");
assert.equal((await getDue(camp.id))[lid.id], undefined);
// answer from Social HQ, in the thread
r = await api("POST", `/api/out/replies/${encodeURIComponent(rep.key)}/send`, { text: "Thanks Sara! Brochure attached link: https://liftline.in" });
assert.equal(r.status, 200, JSON.stringify(r.data));
const ans = sent.at(-1);
assert.equal(ans.to, "sara@desertwarehousing.ae");
assert.match(ans.subject, /^Re: /);
assert.ok(ans.references.length >= 1);
console.log("✓ replies: matched to the person, sorted as interested, follow-ups stopped, answered in thread");

// out of office keeps the sequence but waits; unsubscribe link; bounce
const ahmed = sent.find((m) => m.to === "ahmed@gulflogistics.ae" && !/^Re:/.test(m.subject));
deliver("info.liftline@gmail.com", { from: "ahmed@gulflogistics.ae", subject: "Automatic reply: Away", autoSubmitted: "auto-replied", inReplyTo: ahmed.messageId, text: "I am on leave until Monday." });
await runOutreach(BASE, new Date(t4.getTime() + 5 * 60000));
const ahmedLead = (await api("GET", `/api/out/campaigns/${camp.id}`)).data.leads.find((l) => l.email === "ahmed@gulflogistics.ae");
assert.ok(["active", "done"].includes(ahmedLead.status), "away message doesn't stop the sequence");
const unsubToken = first.headers["List-Unsubscribe"].match(/\/api\/out\/u\/([^>]+)>/)[1];
let res = await api("GET", `/api/out/u/${unsubToken}`, undefined, { raw: true });
assert.match(await res.text(), /Stop these emails\?/);
res = await api("POST", `/api/out/u/${unsubToken}`, undefined, { raw: true });
assert.match(await res.text(), /unsubscribed/);
assert.ok((await getSuppress()).emails[first.to], "unsubscribe adds to the do-not-email list");
// bounce on a new campaign for Coinwise
r = await api("POST", "/api/out/campaigns", { name: "Coinwise schools", brand: "Coinwise Kids", inboxIds: [ibCoin.id], days: [1, 2, 3, 4, 5, 6, 7], startHour: 0, endHour: 24, steps: [{ subject: "Money lessons for {{company}}", body: "Hello {{first_name|there}}" }] });
const camp2 = r.data.campaign;
r = await api("POST", `/api/out/campaigns/${camp2.id}/leads`, { leads: [{ email: "principal@school.example", company: "Green Valley School" }, { email: "sara@desertwarehousing.ae" }] });
assert.equal(r.data.added, 1);
assert.equal(r.data.inOtherCampaign, 1, "never email the same person from two campaigns");
await api("POST", `/api/out/campaigns/${camp2.id}/status`, { status: "active" });
const t5 = new Date(t4.getTime() + 2 * 3600000);
await runOutreach(BASE, t5);
const toSchool = sent.find((m) => m.to === "principal@school.example");
assert.ok(toSchool && toSchool.from === "coinwisekids@gmail.com");
deliver("coinwisekids@gmail.com", { from: "mailer-daemon@googlemail.com", fromName: "Mail Delivery Subsystem", subject: "Delivery Status Notification (Failure)", failedRecipients: ["principal@school.example"], text: "Address not found. Your message wasn't delivered to principal@school.example" });
await runOutreach(BASE, new Date(t5.getTime() + 5 * 60000));
const st2 = await getStats(camp2.id);
assert.equal(st2.bounced, 1);
assert.ok((await getSuppress()).emails["principal@school.example"]);
console.log("✓ away messages wait, unsubscribe link works, bounces stop and go on the do-not-email list, no double emailing across campaigns");

// login failure on send pauses the inbox and alerts
r = await api("POST", `/api/out/campaigns/${camp2.id}/leads`, { leads: [{ email: "head@another.example", company: "Another School" }] });
failNext = Object.assign(new Error("Invalid login: 535-5.7.8 Username and Password not accepted"), { responseCode: 535 });
await runOutreach(BASE, new Date(t5.getTime() + 3 * 3600000));
r = await api("GET", "/api/out/inboxes");
const coin = r.data.inboxes.find((i) => i.email === "coinwisekids@gmail.com");
assert.equal(coin.health, "login");
r = await api("PATCH", `/api/out/inboxes/${coin.id}`, { appPassword: "nnnn mmmm oooo pppp" });
assert.equal(r.data.inbox.health, "ok", "new app password clears the problem");
console.log("✓ a refused login stops that inbox and asks for a new app password");

// ---------- AI sorting + suggested reply ----------
_setAiImpl(async () => JSON.stringify({ label: "question", reason: "asks about delivery", suggested_reply: "Hi! Yes, we deliver to Dubai." }));
await api("PUT", "/api/out/settings", { aiKey: "sk-ant-test" });
r = await api("GET", "/api/out/settings");
assert.equal(r.data.hasAiKey, true);
assert.equal(r.data.aiKey, undefined, "AI key never goes back to the browser");
const ib = (await listInboxes()).find((i) => i.email === "info.liftline@gmail.com");
const { getOutSettings } = await import("../netlify/lib/outreach/data.mjs");
const fu2 = sent.find((m) => m.to === "ahmed@gulflogistics.ae");
const rr = await handleIncoming({ uid: 999, from: "ahmed@gulflogistics.ae", subject: "Re: lifts", inReplyTo: fu2.messageId, references: [], text: "Do you deliver to Dubai?", failedRecipients: [], autoSubmitted: "" }, ib, { siteUrl: BASE, outSettings: await getOutSettings({ withSecrets: true }) });
assert.equal(rr.label, "question");
assert.equal(rr.by, "ai");
assert.match(rr.suggestedReply, /deliver to Dubai/);
console.log("✓ AI sorting double-checks replies and writes a suggested answer");

// ---------- overview, summary ----------
r = await api("GET", "/api/out/overview");
assert.equal(r.status, 200);
assert.ok(r.data.kpis.sent >= 4);
assert.ok(r.data.kpis.toAnswer >= 1);
const sum = await buildSummary(new Date());
const mail = summaryEmail(sum, BASE);
assert.match(mail.text, /LIFTLINE distributors/);
console.log("✓ overview numbers and the daily summary");

// ---------- picture upload for designed emails ----------
res = await api("POST", "/api/out/image", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), { headers: { "content-type": "image/jpeg" } });
const up = await res.data;
assert.match(up.url, /^https:\/\/hq\.test\/m\/.+\.jpg$/);
res = await api("GET", new URL(up.url).pathname, undefined, { raw: true });
assert.equal(res.status, 200);
console.log("✓ email pictures upload and get a public link");

// ---------- Claude tools ----------
assert.ok(TOOLS.some((t) => t.name === "email_overview"));
let tr = await callTool("email_overview", {});
assert.equal(tr.inboxes.length, 2);
tr = await callTool("email_create_campaign", { name: "Claude test", brand: "LIFTLINE", inbox_emails: ["info.liftline@gmail.com"], steps: [{ subject: "Hello {{company}}", body: "Hi {{first_name|there}}" }] });
const cid = tr.created.id;
tr = await callTool("email_add_leads", { campaign_id: cid, leads: [{ email: "new@buyer.example", first_name: "Neha", company: "Buyer Co" }] });
assert.equal(tr.added, 1);
tr = await callTool("email_preview", { campaign_id: cid, step: 0, sample: { company: "Buyer Co" } });
assert.equal(tr.subject, "Hello Buyer Co");
await assert.rejects(() => callTool("email_create_campaign", { name: "x", inbox_emails: ["nobody@gmail.com"], steps: [{ subject: "a", body: "b" }] }), /isn't connected/);
tr = await callTool("email_list_replies", { only_unanswered: true });
assert.ok(tr.replies.length >= 1);
tr = await callTool("email_label_reply", { reply_id: tr.replies[0].reply_id, handled: true });
assert.equal(tr.answered, true);
console.log("✓ Claude tools: overview, create campaign, add people, preview, replies, labels");

console.log("\nEmail outreach: all tests passed");
