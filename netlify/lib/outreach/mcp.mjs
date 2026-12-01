// What Claude can do with email outreach. App passwords never pass through here: inboxes are
// connected by Pratham on the Email → Inboxes screen.

import { HttpError, env, istDateKey } from "../util.mjs";
import {
  listInboxes, listCampaigns, getCampaign, saveCampaign, newCampaign, cleanCampaignFields, getStats, listLeads,
  listReplies, getReply, saveReply, LABELS, LABEL_TEXT, suppress, normEmail, getLidx, getDue,
} from "./data.mjs";
import { importLeads, sendTest, sendReplyTo, activateCampaign, emailFor, setLeadStatus } from "./engine.mjs";
import { inboxView } from "./routes.mjs";
import { spamCheck } from "./template.mjs";

const STEP = {
  type: "object",
  properties: {
    subject: { type: "string", description: "Subject. For follow-ups leave empty to reply in the same thread (\"Re: first subject\")." },
    body: { type: "string", description: "Plain text. Use {{first_name|there}}, {{company|your team}}, {{country}} or any column name from the lead list; {a|b|c} picks one at random." },
    delay_days: { type: "integer", description: "Days after the previous email (ignored for the first email)." },
    design: { type: "string", enum: ["plain", "product"], description: "plain = looks typed by hand (best for first emails); product = card layout with product photos and a button." },
    headline: { type: "string" },
    products: { type: "array", items: { type: "object", properties: { image: { type: "string", description: "Public https picture link" }, name: { type: "string" }, text: { type: "string" }, link: { type: "string" } } } },
    cta_text: { type: "string" }, cta_url: { type: "string" }, logo: { type: "string" }, color: { type: "string", description: "#RRGGBB accent colour" },
  },
};
const CAMPAIGN_FIELDS = {
  name: { type: "string" },
  brand: { type: "string", description: "e.g. LIFTLINE or Coinwise Kids" },
  inbox_emails: { type: "array", items: { type: "string" }, description: "Sending inboxes (must already be connected in Social HQ)." },
  steps: { type: "array", items: STEP },
  timezone: { type: "string", description: "Recipients' time zone, e.g. Asia/Dubai, Africa/Lagos, Asia/Singapore, Asia/Kolkata" },
  days: { type: "array", items: { type: "integer" }, description: "Sending days, 1 = Monday … 7 = Sunday" },
  start_hour: { type: "integer" }, end_hour: { type: "integer" },
  daily_cap: { type: "integer", description: "Max emails per day for this campaign (0 = only the inbox limits)." },
  track_clicks: { type: "boolean" },
};

export const OUT_TOOLS = [
  { name: "email_overview", description: "Email outreach at a glance: connected inboxes with today's sends and health, every campaign's numbers, and replies waiting for an answer.", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  { name: "email_get_campaign", description: "One email campaign: its emails, schedule, numbers and the people in it (status per person).", inputSchema: { type: "object", properties: { campaign_id: { type: "string" }, status: { type: "string", description: "Only people with this status: active, done, replied, bounced, unsubscribed, stopped, paused" } }, required: ["campaign_id"] }, annotations: { readOnlyHint: true } },
  { name: "email_create_campaign", description: "Create a cold email campaign as a draft (nothing is sent until it is started). Confirm the emails with Pratham before starting.", inputSchema: { type: "object", properties: CAMPAIGN_FIELDS, required: ["name", "steps"] } },
  { name: "email_update_campaign", description: "Change a campaign. Only send fields to change. status: active starts sending (paced by the inbox limits), paused stops it.", inputSchema: { type: "object", properties: { campaign_id: { type: "string" }, status: { type: "string", enum: ["active", "paused", "draft"] }, ...CAMPAIGN_FIELDS }, required: ["campaign_id"] } },
  { name: "email_add_leads", description: "Add people to a campaign. Each lead needs email; first_name, company, country, website, city, title and any extra fields become {{variables}}. Skips duplicates, the do-not-email list, people already in another campaign and domains that can't receive mail.", inputSchema: { type: "object", properties: { campaign_id: { type: "string" }, leads: { type: "array", items: { type: "object" } } }, required: ["campaign_id", "leads"] } },
  { name: "email_preview", description: "See exactly how one email of a campaign will look for a sample person (subject, text, HTML) plus spam-word warnings.", inputSchema: { type: "object", properties: { campaign_id: { type: "string" }, step: { type: "integer", description: "0 = first email" }, sample: { type: "object" } }, required: ["campaign_id"] }, annotations: { readOnlyHint: true } },
  { name: "email_send_test", description: "Send one email of a campaign as a test to an address (default Pratham's own email).", inputSchema: { type: "object", properties: { campaign_id: { type: "string" }, step: { type: "integer" }, to: { type: "string" } }, required: ["campaign_id"] } },
  { name: "email_list_replies", description: "Replies to campaigns, newest first, with the sorting label (interested, question, not_now, not_interested, unsubscribe, ooo, other) and a suggested answer when AI sorting is on.", inputSchema: { type: "object", properties: { label: { type: "string" }, campaign_id: { type: "string" }, only_unanswered: { type: "boolean" }, limit: { type: "integer" } } }, annotations: { readOnlyHint: true } },
  { name: "email_reply", description: "Send an answer to a reply, in the same email thread, from the inbox that got it. Show Pratham the text and get his OK first.", inputSchema: { type: "object", properties: { reply_id: { type: "string" }, text: { type: "string" } }, required: ["reply_id", "text"] } },
  { name: "email_label_reply", description: "Change a reply's label and/or mark it answered.", inputSchema: { type: "object", properties: { reply_id: { type: "string" }, label: { type: "string", enum: LABELS }, handled: { type: "boolean" } }, required: ["reply_id"] } },
  { name: "email_do_not_email", description: "Add email addresses or whole domains to the do-not-email list (they are skipped in every campaign).", inputSchema: { type: "object", properties: { values: { type: "array", items: { type: "string" } } }, required: ["values"] } },
];

function siteUrl() {
  return (env("URL") || "").replace(/\/$/, "");
}

async function inboxIdsFor(emails) {
  if (!emails) return undefined;
  const all = await listInboxes();
  const ids = [];
  for (const e of emails) {
    const i = all.find((x) => x.email === normEmail(e));
    if (!i) throw new HttpError(400, `${e} isn't connected in Social HQ. Connected: ${all.map((x) => x.email).join(", ") || "none yet"}. Ask Pratham to connect it on Email → Inboxes.`);
    ids.push(i.id);
  }
  return ids;
}

function fields(args) {
  const b = {};
  for (const [a, k] of [["name", "name"], ["brand", "brand"], ["steps", "steps"], ["timezone", "timezone"], ["days", "days"], ["start_hour", "startHour"], ["end_hour", "endHour"], ["daily_cap", "dailyCap"], ["track_clicks", "trackClicks"]]) if (args[a] !== undefined) b[k] = args[a];
  return b;
}

function campView(c, s, extra = {}) {
  return {
    id: c.id, name: c.name, brand: c.brand, status: c.status, inbox_ids: c.inboxIds, timezone: c.timezone, days: c.days, hours: `${c.startHour}:00–${c.endHour}:00 recipients' time`,
    daily_cap: c.dailyCap || "inbox limits only",
    emails: c.steps.map((st, i) => ({ step: i, subject: st.subject || (i ? "(same thread: Re: first subject)" : ""), body: st.body, delay_days: i ? st.delayDays : 0, design: st.design, products: st.products?.length ? st.products : undefined, cta: st.ctaText ? `${st.ctaText} → ${st.ctaUrl}` : undefined, spam_warnings: spamCheck(st.subject, st.body) })),
    numbers: { sent: s.sent || 0, replied: s.replied || 0, interested: s.interested || 0, bounced: s.bounced || 0, unsubscribed: s.unsubscribed || 0, sent_today: s.days?.[istDateKey(new Date())] || 0 },
    ...extra,
  };
}

export async function callOutTool(name, args = {}) {
  switch (name) {
    case "email_overview": {
      const inboxes = (await listInboxes()).map(inboxView).map((i) => ({ email: i.email, brand: i.brand, sent_today: i.sentToday, limit_today: i.limitToday, daily_limit_goal: i.dailyLimit, health: i.health, note: i.why || undefined }));
      const camps = [];
      for (const c of await listCampaigns()) {
        const s = await getStats(c.id);
        camps.push({ id: c.id, name: c.name, brand: c.brand, status: c.status, people: Object.keys(await getLidx(c.id)).length, still_in_sequence: Object.keys(await getDue(c.id)).length, sent: s.sent || 0, replied: s.replied || 0, interested: s.interested || 0, bounced: s.bounced || 0 });
      }
      const open = (await listReplies({ limit: 300 })).filter((r) => !r.handled && ["interested", "question", "not_now", "other"].includes(r.label));
      return { inboxes, campaigns: camps, replies_waiting: open.length, note: inboxes.length ? undefined : "No inbox connected yet: Pratham connects Gmail inboxes himself on Email → Inboxes (app password)." };
    }
    case "email_get_campaign": {
      const c = await getCampaign(String(args.campaign_id || ""));
      const leads = await listLeads(c.id);
      const counts = {};
      for (const l of leads) counts[l.status] = (counts[l.status] || 0) + 1;
      const shown = (args.status ? leads.filter((l) => l.status === args.status) : leads).slice(0, 200).map((l) => ({ email: l.email, name: l.first_name || "", company: l.company || "", status: l.status, emails_sent: (l.sent || []).length, reply: l.replyLabel || undefined }));
      return campView(c, await getStats(c.id), { people_by_status: counts, people: shown });
    }
    case "email_create_campaign": {
      const b = fields(args);
      b.inboxIds = (await inboxIdsFor(args.inbox_emails)) || [];
      const c = newCampaign(b);
      await saveCampaign(c);
      return { created: campView(c, {}), next: "Add people with email_add_leads, check with email_preview / email_send_test, then start with email_update_campaign status=active after Pratham's OK." };
    }
    case "email_update_campaign": {
      let c = await getCampaign(String(args.campaign_id || ""));
      const b = fields(args);
      const ids = await inboxIdsFor(args.inbox_emails);
      if (ids) b.inboxIds = ids;
      c = cleanCampaignFields(c, b);
      await saveCampaign(c);
      if (args.status === "active") c = await activateCampaign(c);
      else if (args.status) { c.status = args.status; await saveCampaign(c); }
      return { updated: campView(c, await getStats(c.id)) };
    }
    case "email_add_leads": {
      if (!Array.isArray(args.leads) || !args.leads.length) throw new HttpError(400, "leads must be a list of people with an email.");
      return await importLeads(String(args.campaign_id || ""), args.leads);
    }
    case "email_preview": {
      const c = await getCampaign(String(args.campaign_id || ""));
      const i = Math.max(0, Math.min(c.steps.length - 1, Number(args.step) || 0));
      const ib = (await listInboxes()).find((x) => x.id === c.inboxIds?.[0]) || { email: "you@example.com", fromName: "You", signature: "" };
      const sample = { id: "preview", email: "sample@company.com", first_name: "Rahul", company: "Sample Logistics Pvt Ltd", country: "UAE", ...(args.sample || {}) };
      const first = emailFor(c, sample, 0, ib, siteUrl()).subject;
      const m = emailFor(c, { ...sample, sent: [{ subject: first }] }, i, ib, siteUrl());
      return { from: `${ib.fromName} <${ib.email}>`, subject: m.subject, text: m.text, html_length: m.html.length, spam_warnings: spamCheck(c.steps[i].subject, c.steps[i].body) };
    }
    case "email_send_test": {
      return await sendTest({ campId: String(args.campaign_id || ""), stepIndex: Number(args.step) || 0, to: args.to || "prathambansal15398@gmail.com", siteUrl: siteUrl() });
    }
    case "email_list_replies": {
      let list = await listReplies({ limit: 500 });
      if (args.label) list = list.filter((r) => r.label === args.label);
      else list = list.filter((r) => r.label !== "bounce");
      if (args.campaign_id) list = list.filter((r) => r.campaignId === args.campaign_id);
      if (args.only_unanswered) list = list.filter((r) => !r.handled);
      return { replies: list.slice(0, Math.min(Number(args.limit) || 30, 100)).map((r) => ({ reply_id: r.key, at: r.at, from: r.from, name: r.fromName || r.leadName, company: r.company, campaign: r.campaignName, label: LABEL_TEXT[r.label] || r.label, sorted_by: r.by, answered: r.handled, text: r.fresh, suggested_reply: r.suggestedReply || undefined, our_answers: r.answers?.length ? r.answers : undefined })) };
    }
    case "email_reply": {
      const r = await getReply(String(args.reply_id || ""));
      return await sendReplyTo(r, args.text);
    }
    case "email_label_reply": {
      const r = await getReply(String(args.reply_id || ""));
      if (args.label) {
        if (!LABELS.includes(args.label)) throw new HttpError(400, "Unknown label.");
        r.label = args.label;
        r.by = "Claude";
        if (args.label === "unsubscribe") await suppress([r.from], "asked to stop");
        if (["unsubscribe", "not_interested"].includes(args.label)) await setLeadStatus(r.campaignId, r.leadId, args.label === "unsubscribe" ? "unsubscribed" : "stopped").catch(() => {});
      }
      if (args.handled !== undefined) r.handled = !!args.handled;
      await saveReply(r);
      return { reply_id: r.key, label: r.label, answered: r.handled };
    }
    case "email_do_not_email": {
      return { added: await suppress(args.values || [], "added by Claude") };
    }
    default:
      throw new HttpError(404, `Unknown tool ${name}`);
  }
}
