// Email outreach screens' API (/api/out/*), plus the two public links in emails:
// /api/out/u/<token> (unsubscribe) and /api/out/c/<token> (link click, only if click tracking is on).

import { json, readJSON, HttpError, istDateKey } from "../util.mjs";
import { verify } from "../crypto.mjs";
import { getJSON, setJSON } from "../store.mjs";
import { saveBuffer } from "../media.mjs";
import { logEvent } from "../audit.mjs";
import {
  K, listInboxes, getInbox, saveInbox, newInbox, applyInboxPatch, publicInbox, getInboxState, saveInboxState, del,
  listCampaigns, getCampaign, saveCampaign, newCampaign, cleanCampaignFields, getStats, listLeads, getDue, getLidx,
  getSuppress, suppress, unsuppress, getOutSettings, updateOutSettings, listReplies, getReply, saveReply, LABELS, LABEL_TEXT, normEmail,
} from "./data.mjs";
import { verifyLogin } from "./mail.mjs";
import { importLeads, removeLead, setLeadStatus, runOutreach, sendTest, sendReplyTo, activateCampaign, limitToday, emailFor, inWindow, localParts } from "./engine.mjs";
import { spamCheck, escHtml } from "./template.mjs";

export function inboxView(i) {
  const st = i._state || {};
  const now = new Date();
  const today = st.day === istDateKey(now) ? st.sentToday || 0 : 0;
  const limit = limitToday(i, now);
  let health = "ok";
  let why = "";
  if (i.paused) { health = "paused"; why = "Paused by you"; }
  else if (st.loginError) { health = "login"; why = "Google refused the app password — paste a new one"; }
  else if (st.autoPaused) { health = "paused"; why = `Paused automatically: ${st.autoPaused.why}`; }
  else if (st.blockedUntil && now < new Date(st.blockedUntil)) { health = "limit"; why = "Gmail's daily limit was reached; sending again tomorrow"; }
  else if (st.readError) { health = "warn"; why = `Couldn't read new mail last time: ${st.readError.text}`; }
  const { _state, ...rest } = i;
  return { ...publicInbox(rest), sentToday: today, limitToday: limit, health, why, lastCheckedAt: st.lastCheckedAt || null, lastSentAt: st.lastSentAt || null, nextSendAt: st.nextSendAt || null, lastError: st.lastError || null };
}

async function campaignSummary(c) {
  const s = await getStats(c.id);
  const due = await getDue(c.id);
  const lidx = await getLidx(c.id);
  const dk = istDateKey(new Date());
  return {
    id: c.id, name: c.name, brand: c.brand, status: c.status, inboxIds: c.inboxIds, steps: c.steps.length, createdAt: c.createdAt,
    leads: Object.keys(lidx).length, waiting: Object.keys(due).length, contacted: s.steps?.[0] || 0,
    sent: s.sent || 0, sentToday: s.days?.[dk] || 0, replied: s.replied || 0, interested: s.interested || 0, bounced: s.bounced || 0, unsubscribed: s.unsubscribed || 0, clicked: s.clicked || 0,
    sendingNow: c.status === "active" && inWindow(c),
  };
}

function page(title, body) {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escHtml(title)}</title></head>
<body style="margin:0;background:#f4f5f7;font-family:Arial,Helvetica,sans-serif;color:#1f2430"><div style="max-width:460px;margin:12vh auto;background:#fff;border-radius:12px;padding:28px;box-shadow:0 2px 12px rgba(0,0,0,.06)">${body}</div></body></html>`, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

async function doUnsubscribe(token) {
  const t = verify(token, "out-unsub");
  if (!t?.e) return false;
  await suppress([t.e], "unsubscribe link");
  if (t.c) {
    try {
      const lidx = await getLidx(t.c);
      const leadId = lidx[normEmail(t.e)];
      if (leadId) {
        const lead = await setLeadStatus(t.c, leadId, "unsubscribed");
        if (lead) {
          const s = await getStats(t.c);
          s.unsubscribed = (s.unsubscribed || 0) + 1;
          await setJSON(K.stats(t.c), s);
        }
      }
    } catch (_) { /* campaign removed: the do-not-email list still has them */ }
  }
  return true;
}

export function outreachRoutes(route, { siteUrl }) {
  const site = (req, context) => siteUrl(req, context);

  // ---------- public links inside emails ----------
  route("GET", "/api/out/u/:token", async ({ params }) => {
    const t = verify(params.token, "out-unsub");
    if (!t?.e) return page("Link not valid", "<h2 style='margin-top:0'>This link isn't valid</h2><p>Reply to the email with “unsubscribe” and you won't hear from us again.</p>");
    return page("Unsubscribe", `<h2 style="margin-top:0">Stop these emails?</h2><p style="color:#5b6170">${escHtml(t.e)}</p><form method="post"><button type="submit" style="background:#1f2430;color:#fff;border:0;border-radius:8px;padding:12px 20px;font-size:15px;cursor:pointer">Yes, unsubscribe me</button></form>`);
  }, { open: true });
  route("POST", "/api/out/u/:token", async ({ params }) => {
    const ok = await doUnsubscribe(params.token);
    return ok ? page("Unsubscribed", "<h2 style='margin-top:0'>Done — you're unsubscribed</h2><p style='color:#5b6170'>You won't get any more of these emails. Sorry for the trouble.</p>") : page("Link not valid", "<h2 style='margin-top:0'>This link isn't valid</h2>");
  }, { open: true });
  route("GET", "/api/out/c/:token", async ({ params }) => {
    const t = verify(params.token, "out-click");
    if (!t?.u || !/^https?:\/\//.test(t.u)) return page("Link not valid", "<h2 style='margin-top:0'>This link isn't valid</h2>");
    if (t.c) {
      try {
        const s = await getStats(t.c);
        s.clicked = (s.clicked || 0) + 1;
        await setJSON(K.stats(t.c), s);
      } catch (_) { /* ignore */ }
    }
    return new Response(null, { status: 302, headers: { Location: t.u, "cache-control": "no-store" } });
  }, { open: true });

  // ---------- overview ----------
  route("GET", "/api/out/overview", async () => {
    const inboxes = (await listInboxes()).map(inboxView);
    const camps = await Promise.all((await listCampaigns()).map(campaignSummary));
    const replies = await listReplies({ limit: 300 });
    const open = replies.filter((r) => !r.handled && ["interested", "question", "not_now", "other"].includes(r.label));
    const run = (await getJSON(K.run)) || null;
    const dk = istDateKey(new Date());
    return json({
      inboxes, campaigns: camps,
      kpis: {
        sentToday: camps.reduce((a, c) => a + c.sentToday, 0),
        sent: camps.reduce((a, c) => a + c.sent, 0),
        replied: camps.reduce((a, c) => a + c.replied, 0),
        interested: camps.reduce((a, c) => a + c.interested, 0),
        bounced: camps.reduce((a, c) => a + c.bounced, 0),
        toAnswer: open.length,
        repliesToday: replies.filter((r) => istDateKey(r.seenAt || r.at) === dk && r.label !== "bounce").length,
      },
      latest: replies.filter((r) => r.label !== "bounce").slice(0, 6).map((r) => ({ key: r.key, from: r.from, fromName: r.fromName, company: r.company, label: r.label, fresh: r.fresh.slice(0, 160), at: r.at, handled: r.handled, campaignName: r.campaignName })),
      run: run ? { at: run.at, recent: (run.recent || []).slice(0, 25) } : null,
    });
  });
  route("POST", "/api/out/run", async ({ req, context }) => json(await runOutreach(site(req, context))));

  // ---------- inboxes ----------
  route("GET", "/api/out/inboxes", async () => json({ inboxes: (await listInboxes()).map(inboxView) }));
  route("POST", "/api/out/inboxes", async ({ req }) => {
    const b = await readJSON(req);
    const existing = await listInboxes();
    const email = normEmail(b.email);
    if (existing.some((i) => i.email === email)) throw new HttpError(400, "That inbox is already connected. Use Edit to change its app password.");
    const ib = newInbox(b);
    let first;
    try {
      first = await verifyLogin(ib);
    } catch (e) {
      throw new HttpError(400, `Google didn't accept that login: ${String(e.message || e).slice(0, 200)}. Check the email address and paste the 16-letter app password again (2-Step Verification must be on).`);
    }
    await saveInbox(ib);
    await saveInboxState({ id: ib.id, lastUid: first?.uidNext ? first.uidNext - 1 : 0, uidValidity: first?.uidValidity || null });
    await logEvent(req, "email inbox connected", { email: ib.email });
    return json({ inbox: inboxView({ ...ib, _state: await getInboxState(ib.id) }) });
  });
  route("PATCH", "/api/out/inboxes/:id", async ({ req, params }) => {
    const b = await readJSON(req);
    const ib = applyInboxPatch(await getInbox(params.id), b);
    const st = await getInboxState(ib.id);
    if (b.appPassword) {
      try { await verifyLogin(ib); } catch (e) { throw new HttpError(400, `Google didn't accept that app password: ${String(e.message || e).slice(0, 200)}`); }
      st.loginError = null;
    }
    if (b.paused === false) { st.autoPaused = null; st.blockedUntil = null; }
    await saveInbox(ib);
    await saveInboxState(st);
    return json({ inbox: inboxView({ ...ib, _state: st }) });
  });
  route("DELETE", "/api/out/inboxes/:id", async ({ req, params }) => {
    const ib = await getInbox(params.id);
    for (const c of await listCampaigns()) {
      if (c.inboxIds?.includes(ib.id) && c.status === "active") throw new HttpError(400, `“${c.name}” is still sending from this inbox. Pause it or take the inbox out of it first.`);
    }
    await del(K.inbox(ib.id));
    await del(K.istate(ib.id));
    await logEvent(req, "email inbox removed", { email: ib.email });
    return json({ ok: true });
  });
  route("POST", "/api/out/inboxes/:id/test", async ({ req, params }) => {
    const b = await readJSON(req);
    const ib = await getInbox(params.id);
    const to = normEmail(b.to || (await getOutSettings()).summaryTo);
    const { sendMail } = await import("./mail.mjs");
    await sendMail(ib, { to, subject: `Test from Social HQ (${ib.email})`, text: `This test email came from ${ib.email} through Social HQ.\n\nIf you can read it, sending works.`, html: `<p style="font-family:Arial,sans-serif">This test email came from <b>${escHtml(ib.email)}</b> through Social HQ.</p><p style="font-family:Arial,sans-serif">If you can read it, sending works.</p>` });
    return json({ ok: true, to });
  });

  // ---------- campaigns ----------
  route("GET", "/api/out/campaigns", async () => json({ campaigns: await Promise.all((await listCampaigns()).map(campaignSummary)) }));
  route("POST", "/api/out/campaigns", async ({ req }) => {
    const c = newCampaign(await readJSON(req));
    await saveCampaign(c);
    await logEvent(req, "email campaign created", { name: c.name });
    return json({ campaign: c });
  });
  route("GET", "/api/out/campaigns/:id", async ({ params, url }) => {
    const c = await getCampaign(params.id);
    const leads = await listLeads(c.id);
    const counts = {};
    for (const l of leads) counts[l.status] = (counts[l.status] || 0) + 1;
    const status = url.searchParams.get("status");
    const shown = (status ? leads.filter((l) => l.status === status) : leads).sort((a, b) => (b.lastReplyAt || b.lastSentAt || b.addedAt || "").localeCompare(a.lastReplyAt || a.lastSentAt || a.addedAt || "")).slice(0, 500);
    const lp = localParts(new Date(), c.timezone);
    return json({
      campaign: c, summary: await campaignSummary(c), stats: await getStats(c.id), counts, total: leads.length,
      leads: shown.map((l) => ({ id: l.id, email: l.email, first_name: l.first_name || "", company: l.company || "", country: l.country || "", status: l.status, step: l.step, nextAt: l.nextAt, lastSentAt: l.lastSentAt, replyLabel: l.replyLabel || "", lastReplyAt: l.lastReplyAt || null, sent: (l.sent || []).length })),
      localTime: `${String(lp.h).padStart(2, "0")}:${String(lp.min).padStart(2, "0")}`,
      warnings: c.steps.map((s) => spamCheck(s.subject, s.body)),
    });
  });
  route("PUT", "/api/out/campaigns/:id", async ({ req, params }) => {
    const c = cleanCampaignFields(await getCampaign(params.id), await readJSON(req));
    await saveCampaign(c);
    return json({ campaign: c });
  });
  route("POST", "/api/out/campaigns/:id/status", async ({ req, params }) => {
    const b = await readJSON(req);
    const c = await getCampaign(params.id);
    if (b.status === "active") await activateCampaign(c);
    else if (["paused", "draft"].includes(b.status)) { c.status = b.status; await saveCampaign(c); }
    else throw new HttpError(400, "Unknown status.");
    await logEvent(req, `email campaign ${b.status}`, { name: c.name });
    return json({ campaign: c });
  });
  route("DELETE", "/api/out/campaigns/:id", async ({ req, params }) => {
    const c = await getCampaign(params.id);
    if (c.status === "active") throw new HttpError(400, "Pause the campaign before deleting it.");
    for (const l of await listLeads(c.id)) await del(K.lead(c.id, l.id));
    await del(K.due(c.id));
    await del(K.lidx(c.id));
    await del(K.stats(c.id));
    await del(K.camp(c.id));
    await logEvent(req, "email campaign deleted", { name: c.name });
    return json({ ok: true });
  });
  route("POST", "/api/out/campaigns/:id/leads", async ({ req, params }) => {
    const b = await readJSON(req);
    if (!Array.isArray(b.leads) || !b.leads.length) throw new HttpError(400, "No people to add.");
    return json(await importLeads(params.id, b.leads, { checkMx: b.checkMx !== false }));
  });
  route("DELETE", "/api/out/campaigns/:id/leads/:leadId", async ({ params }) => { await removeLead(params.id, params.leadId); return json({ ok: true }); });
  route("POST", "/api/out/campaigns/:id/leads/:leadId", async ({ req, params }) => {
    const b = await readJSON(req);
    if (!["active", "paused", "stopped"].includes(b.status)) throw new HttpError(400, "Unknown status.");
    return json({ lead: await setLeadStatus(params.id, params.leadId, b.status) });
  });
  route("POST", "/api/out/campaigns/:id/preview", async ({ req, params, context }) => {
    const b = await readJSON(req);
    const c = b.campaign ? cleanCampaignFields(await getCampaign(params.id), b.campaign) : await getCampaign(params.id);
    const stepIndex = Math.max(0, Math.min(c.steps.length - 1, Number(b.step) || 0));
    let inbox = { email: "you@example.com", fromName: "You", signature: "" };
    if (c.inboxIds?.[0]) { try { inbox = await getInbox(c.inboxIds[0]); } catch (_) { /* removed */ } }
    const sample = { id: "preview", email: "sample@company.com", first_name: "Rahul", company: "Sample Logistics Pvt Ltd", country: "UAE", ...(b.sample || {}) };
    const first = emailFor(c, sample, 0, inbox, site(req, context)).subject;
    const msg = emailFor(c, { ...sample, sent: [{ subject: first }] }, stepIndex, inbox, site(req, context));
    return json({ ...msg, from: `${inbox.fromName} <${inbox.email}>`, warnings: spamCheck(c.steps[stepIndex].subject, c.steps[stepIndex].body) });
  });
  route("POST", "/api/out/campaigns/:id/test", async ({ req, params, context }) => {
    const b = await readJSON(req);
    return json(await sendTest({ campId: params.id, stepIndex: Number(b.step) || 0, to: b.to, inboxId: b.inboxId, siteUrl: site(req, context) }));
  });

  // ---------- pictures for designed emails ----------
  route("POST", "/api/out/image", async ({ req, context }) => {
    const mime = (req.headers.get("content-type") || "").split(";")[0];
    if (!/^image\/(jpeg|png|webp|gif)$/.test(mime)) throw new HttpError(400, "Upload a JPG, PNG, WEBP or GIF picture.");
    const buf = Buffer.from(await req.arrayBuffer());
    if (buf.length > 4 * 1024 * 1024) throw new HttpError(400, "Keep email pictures under 4 MB (under 300 KB loads fastest).");
    const meta = await saveBuffer({ name: req.headers.get("x-file-name") || "email-picture", mime, buf });
    const ext = mime === "image/png" ? "png" : mime === "image/gif" ? "gif" : mime === "image/webp" ? "webp" : "jpg";
    return json({ url: `${site(req, context)}/m/${meta.id}.${ext}`, id: meta.id, size: buf.length });
  });

  // ---------- replies ----------
  route("GET", "/api/out/replies", async ({ url }) => {
    const label = url.searchParams.get("label");
    const camp = url.searchParams.get("campaign");
    const open = url.searchParams.get("open") === "1";
    let list = await listReplies({ limit: 500 });
    if (label) list = list.filter((r) => r.label === label);
    else list = list.filter((r) => r.label !== "bounce");
    if (camp) list = list.filter((r) => r.campaignId === camp);
    if (open) list = list.filter((r) => !r.handled);
    return json({ replies: list.slice(0, 300), labels: LABELS.map((k) => ({ key: k, text: LABEL_TEXT[k] })) });
  });
  route("GET", "/api/out/replies/:key", async ({ params }) => json({ reply: await getReply(params.key) }));
  route("POST", "/api/out/replies/:key", async ({ req, params }) => {
    const b = await readJSON(req);
    const r = await getReply(params.key);
    if (b.label !== undefined) {
      if (!LABELS.includes(b.label)) throw new HttpError(400, "Unknown label.");
      if (r.label !== "interested" && b.label === "interested") {
        const s = await getStats(r.campaignId);
        s.interested = (s.interested || 0) + 1;
        await setJSON(K.stats(r.campaignId), s);
      }
      if (b.label === "unsubscribe") await suppress([r.from], "asked to stop");
      r.label = b.label;
      r.by = "you";
    }
    if (b.handled !== undefined) r.handled = !!b.handled;
    if (b.note !== undefined) r.note = String(b.note || "").slice(0, 1000);
    await saveReply(r);
    return json({ reply: r });
  });
  route("POST", "/api/out/replies/:key/send", async ({ req, params }) => {
    const b = await readJSON(req);
    const r = await getReply(params.key);
    const out = await sendReplyTo(r, b.text);
    await logEvent(req, "email reply sent", { to: r.from });
    return json(out);
  });

  // ---------- do-not-email list ----------
  route("GET", "/api/out/suppress", async () => {
    const s = await getSuppress();
    const rows = [...Object.entries(s.emails).map(([v, x]) => ({ value: v, ...x })), ...Object.entries(s.domains).map(([v, x]) => ({ value: v, domain: true, ...x }))].sort((a, b) => (b.at || "").localeCompare(a.at || ""));
    return json({ rows: rows.slice(0, 2000), total: rows.length });
  });
  route("POST", "/api/out/suppress", async ({ req }) => {
    const b = await readJSON(req);
    const vals = String(b.values || "").split(/[\s,;]+/).filter(Boolean);
    return json({ added: await suppress(vals, "added by you") });
  });
  route("DELETE", "/api/out/suppress/:value", async ({ params }) => { await unsuppress(params.value); return json({ ok: true }); });

  // ---------- settings ----------
  route("GET", "/api/out/settings", async () => json(await getOutSettings()));
  route("PUT", "/api/out/settings", async ({ req }) => json(await updateOutSettings(await readJSON(req))));
}
