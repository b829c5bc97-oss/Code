// Social HQ — Email outreach screens: Overview, Campaign editor, Replies, Inboxes, Settings.
// Plain JavaScript; uses the helpers from app.js (passed in), so it looks and works like the rest.

export function emailScreens(h) {
  const { api, esc, main, toast, go, render, $, $$, num, ago, whenText } = h;

  const LABEL = { interested: "Interested", question: "Question", not_now: "Not now", not_interested: "Not interested", unsubscribe: "Unsubscribe", ooo: "Out of office", bounce: "Bounced", other: "Other" };
  const LABEL_CLS = { interested: "ok", question: "scheduled", not_now: "needs_ok", not_interested: "draft", unsubscribe: "failed", ooo: "draft", bounce: "failed", other: "draft" };
  const LEAD_TEXT = { active: "In sequence", done: "All emails sent", replied: "Replied", bounced: "Bounced", unsubscribed: "Unsubscribed", stopped: "Not interested", paused: "Paused" };
  const LEAD_CLS = { active: "scheduled", done: "draft", replied: "ok", bounced: "failed", unsubscribed: "failed", stopped: "draft", paused: "needs_ok" };
  const CAMP_TEXT = { draft: "Draft", active: "Sending", paused: "Paused" };
  const CAMP_CLS = { draft: "draft", active: "ok", paused: "needs_ok" };
  const HEALTH = { ok: ["ok", "Working"], paused: ["needs_ok", "Paused"], login: ["failed", "New app password needed"], limit: ["needs_ok", "Gmail limit for today"], warn: ["needs_ok", "Check"] };
  const TZS = [["Asia/Kolkata", "India"], ["Asia/Dubai", "UAE / Oman"], ["Asia/Riyadh", "Saudi Arabia / Qatar / Kuwait"], ["Africa/Lagos", "Nigeria / West Africa"], ["Africa/Nairobi", "Kenya / East Africa"], ["Africa/Johannesburg", "South Africa"], ["Africa/Cairo", "Egypt"], ["Asia/Singapore", "Singapore / Malaysia"], ["Asia/Jakarta", "Indonesia (Jakarta)"], ["Asia/Bangkok", "Thailand / Vietnam"], ["Asia/Manila", "Philippines"], ["Asia/Dhaka", "Bangladesh"], ["Europe/Istanbul", "Turkey"], ["Europe/Warsaw", "Poland / Central Europe"], ["Europe/London", "UK"], ["America/New_York", "USA East"], ["America/Chicago", "USA Central"], ["America/Los_Angeles", "USA West"]];
  const DAYS = [[1, "Mon"], [2, "Tue"], [3, "Wed"], [4, "Thu"], [5, "Fri"], [6, "Sat"], [7, "Sun"]];
  const pill = (cls, text) => `<span class="pill p-${cls}">${esc(text)}</span>`;

  function sub(active) {
    const tabs = [["/email", "Overview"], ["/email-replies", "Replies"], ["/email-inboxes", "Inboxes"], ["/email-settings", "Settings"]];
    return `<div class="seg">${tabs.map(([p, l]) => (p === active ? `<button type="button" class="on">${l}</button>` : `<a href="#${p}">${l}</a>`)).join("")}</div>`;
  }
  const kpi = (l, v, s) => `<div class="kpi"><span class="l">${esc(l)}</span><span class="v">${esc(v)}</span><span class="s">${esc(s)}</span></div>`;
  const rate = (a, b) => (b ? `${Math.round((a / b) * 1000) / 10}%` : "—");

  async function newCampaign() {
    const r = await api("POST", "/api/out/campaigns", { name: "New campaign" });
    go(`#/email-campaign?id=${r.campaign.id}`);
  }

  // ---------- Overview ----------
  async function screenEmail() {
    const d = await api("GET", "/api/out/overview");
    const k = d.kpis;
    const inboxCards = d.inboxes.length
      ? d.inboxes.map((i) => { const [cls, t] = HEALTH[i.health] || HEALTH.ok; return `<div class="card tight"><div class="row between"><b style="font-size:14px">${esc(i.email)}</b>${pill(cls, t)}</div><div class="muted small">${esc(i.brand || "No brand")} · ${i.sentToday} of ${i.limitToday} sent today${i.rampOn && i.limitToday < i.dailyLimit ? ` · growing to ${i.dailyLimit}/day` : ""}</div>${i.why ? `<div class="note warn small">${esc(i.why)}</div>` : ""}</div>`; }).join("")
      : `<div class="card"><p>No inbox connected yet. Connect your Gmail first — it takes 2 minutes.</p><a class="btn primary" href="#/email-inboxes" style="align-self:flex-start">Connect an inbox</a></div>`;
    const rows = d.campaigns.map((c) => `<tr><td><a href="#/email-campaign?id=${esc(c.id)}" style="font-weight:600;text-decoration:none">${esc(c.name)}</a><div class="muted small">${esc(c.brand || "")}</div></td><td>${pill(CAMP_CLS[c.status], CAMP_TEXT[c.status])}${c.status === "active" ? `<div class="muted small">${c.sendingNow ? "In sending hours" : "Outside sending hours"}</div>` : ""}</td><td>${num(c.leads)}<div class="muted small">${num(c.waiting)} still in sequence</div></td><td>${num(c.sentToday)}</td><td>${num(c.sent)}</td><td>${num(c.replied)} <span class="muted small">${rate(c.replied, c.contacted)}</span></td><td>${num(c.interested)}</td><td>${num(c.bounced)} <span class="muted small">${rate(c.bounced, c.sent)}</span></td></tr>`).join("");
    const latest = d.latest.map((r) => `<a class="list-row" style="grid-template-columns:90px minmax(0,1fr) auto;text-decoration:none;color:inherit" href="#/email-replies?id=${encodeURIComponent(r.key)}"><span class="muted small">${esc(ago(r.at))}</span><div style="min-width:0"><b style="font-size:14px">${esc(r.company || r.fromName || r.from)}</b><div class="what">${esc(r.fresh)}</div></div>${pill(LABEL_CLS[r.label], LABEL[r.label])}</a>`).join("");
    const act = (d.run?.recent || []).slice(0, 12).map((x) => `<div class="list-row" style="grid-template-columns:90px minmax(0,1fr)"><span class="muted small">${esc(ago(x.at))}</span><span class="small">${x.sent ? `Sent to <b>${esc(x.sent)}</b> from ${esc(x.from)} · ${esc(x.campaign)} (email ${x.step})` : x.reply ? `Reply from <b>${esc(x.reply)}</b> · ${esc(LABEL[x.label] || x.label)}` : x.bounce ? `Bounced: ${esc(x.bounce)}` : x.summary ? `Daily summary sent to ${esc(x.summary)}` : `<span style="color:var(--red)">${esc(x.error || "")}</span>`}</span></div>`).join("");
    main(`
      <header class="head"><div><p class="sub">Cold email from your own Gmail inboxes · replies, follow-ups and limits handled for you</p><h1>Email</h1></div><div class="row">${sub("/email")}<button class="btn primary" id="new-camp" type="button">+ New campaign</button></div></header>
      <section class="grid g-kpi">${kpi("Sent today", num(k.sentToday), `${num(k.sent)} in total`)}${kpi("Replies", num(k.replied), `${num(k.repliesToday)} today`)}${kpi("Interested", num(k.interested), "People who want details or a call")}${kpi("To answer", num(k.toAnswer), k.toAnswer ? "Open Replies" : "All answered")}${kpi("Bounced", num(k.bounced), `${rate(k.bounced, k.sent)} of sent · keep under 3%`)}</section>
      <section class="stack" style="gap:10px"><div class="row between"><h2 style="margin:0">Inboxes</h2><a class="btn sm" href="#/email-inboxes">Manage inboxes</a></div><div class="grid g-2">${inboxCards}</div></section>
      <section class="card"><div class="row between"><h2>Campaigns</h2></div>${d.campaigns.length ? `<div class="tbl"><table><thead><tr><th>Campaign</th><th>Status</th><th>People</th><th>Sent today</th><th>Sent</th><th>Replies</th><th>Interested</th><th>Bounced</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<p class="muted">No campaigns yet.</p><button class="btn primary" type="button" id="new-camp2" style="align-self:flex-start">+ Create your first campaign</button>`}</section>
      <div class="grid g-2">
        <section class="card"><div class="row between"><h2>Latest replies</h2><a href="#/email-replies" style="font-size:14px;font-weight:600;text-decoration:none">All replies →</a></div>${latest || '<p class="muted">No replies yet.</p>'}</section>
        <section class="card"><div class="row between"><h2>What the timer did</h2><span class="row" style="gap:8px"><span class="muted small">${d.run ? `Last run ${esc(ago(d.run.at))}` : "Not run yet"}</span><button class="btn sm" id="run-now" type="button">Run now</button></span></div><p class="muted small">Every 5 minutes Social HQ reads your inboxes for replies and sends the next emails, slowly, inside each campaign's hours.</p>${act || '<p class="muted">Nothing yet.</p>'}</section>
      </div>`);
    $("#new-camp").onclick = newCampaign;
    if ($("#new-camp2")) $("#new-camp2").onclick = newCampaign;
    $("#run-now").onclick = async (e) => {
      e.target.disabled = true;
      try { await api("POST", "/api/out/run"); toast("Done"); render(); } catch (err) { toast(err.message, true); e.target.disabled = false; }
    };
  }

  // ---------- Inboxes ----------
  async function screenEmailInboxes(q) {
    const d = await api("GET", "/api/out/inboxes");
    const editId = q.get("edit");
    const card = (i) => {
      const [cls, t] = HEALTH[i.health] || HEALTH.ok;
      const editing = editId === i.id;
      return `<section class="card">
        <div class="row between"><div class="stack" style="gap:2px"><b style="font-size:16px">${esc(i.email)}</b><span class="muted small">${esc(i.fromName)} · ${esc(i.brand || "No brand")}</span></div>${pill(cls, t)}</div>
        ${i.why ? `<p class="note ${i.health === "login" ? "bad" : "warn"}">${esc(i.why)}</p>` : ""}
        <div class="grid g-kpi">${kpi("Sent today", `${i.sentToday} / ${i.limitToday}`, i.rampOn ? `Grows by ${i.rampStep}/day to ${i.dailyLimit}` : "Fixed daily limit")}${kpi("Last reply check", i.lastCheckedAt ? ago(i.lastCheckedAt) : "—", "Every 5 minutes")}${kpi("Last email sent", i.lastSentAt ? ago(i.lastSentAt) : "—", i.nextSendAt && new Date(i.nextSendAt) > new Date() ? `Next not before ${whenText(i.nextSendAt)}` : "Ready")}</div>
        ${i.lastError ? `<p class="muted small">Last problem (${esc(ago(i.lastError.at))}): ${esc(i.lastError.text)}</p>` : ""}
        ${editing ? `<form class="stack" data-edit="${esc(i.id)}">
          <div class="grid g-2"><label class="f">From name<input name="fromName" value="${esc(i.fromName)}"></label><label class="f">Brand<input name="brand" value="${esc(i.brand || "")}"></label></div>
          <div class="grid g-3"><label class="f">Daily limit (goal)<input name="dailyLimit" type="number" min="1" max="400" value="${i.dailyLimit}"></label><label class="f">Start at (per day)<input name="rampStart" type="number" min="1" max="100" value="${i.rampStart}"></label><label class="f">Add each day<input name="rampStep" type="number" min="0" max="50" value="${i.rampStep}"></label></div>
          <label class="check"><input type="checkbox" name="rampOn" ${i.rampOn ? "checked" : ""}> Start slow and grow each day (recommended for new or free Gmail inboxes)</label>
          <label class="check"><input type="checkbox" name="restartRamp"> Restart the slow start from today</label>
          <label class="f">Signature (added under every email)<textarea name="signature" rows="4">${esc(i.signature || "")}</textarea></label>
          <label class="f">New app password (only if Google asked for a new one)<input name="appPassword" type="password" autocomplete="new-password" placeholder="Leave empty to keep the current one"></label>
          <div class="row"><button class="btn primary" type="submit">Save</button><a class="btn" href="#/email-inboxes">Cancel</a></div></form>`
        : `<div class="row" style="gap:8px"><a class="btn sm" href="#/email-inboxes?edit=${esc(i.id)}">Edit</a><button class="btn sm" type="button" data-pause="${esc(i.id)}" data-p="${i.paused ? "0" : "1"}">${i.paused || i.health === "paused" ? "Switch back on" : "Pause"}</button><button class="btn sm" type="button" data-test="${esc(i.id)}">Send a test to me</button><button class="btn sm danger" type="button" data-del="${esc(i.id)}" data-name="${esc(i.email)}">Remove</button></div>`}
      </section>`;
    };
    main(`
      <header class="head"><div><p class="sub">The Gmail inboxes Social HQ sends from and reads replies in</p><h1>Email · Inboxes</h1></div><div class="row">${sub("/email-inboxes")}</div></header>
      ${d.inboxes.map(card).join("")}
      <section class="card"><h2>Connect a Gmail inbox</h2>
        <ol class="tiplist" style="margin:0;padding-left:18px;line-height:1.7;font-size:14px">
          <li>Sign in to the Gmail account, open <a href="https://myaccount.google.com/signinoptions/twosv" target="_blank" rel="noopener">2-Step Verification</a> and make sure it's <b>on</b>.</li>
          <li>Open <a href="https://myaccount.google.com/apppasswords" target="_blank" rel="noopener">App passwords</a>, type <b>Social HQ</b> as the name and press <b>Create</b>.</li>
          <li>Copy the 16-letter password Google shows and paste it below. You type it yourself; it's stored locked (encrypted) and never shown again.</li>
        </ol>
        <form class="stack" id="ib-form">
          <div class="grid g-2"><label class="f">Gmail address<input name="email" type="email" required placeholder="info.liftline@gmail.com"></label><label class="f">App password (16 letters)<input name="appPassword" type="password" autocomplete="new-password" required placeholder="abcd efgh ijkl mnop"></label></div>
          <div class="grid g-2"><label class="f">From name (what people see)<input name="fromName" placeholder="Pratham | LIFTLINE"></label><label class="f">Brand<input name="brand" list="brands" placeholder="LIFTLINE"><datalist id="brands"><option>LIFTLINE</option><option>Coinwise Kids</option></datalist></label></div>
          <div class="grid g-3"><label class="f">Daily limit (goal)<input name="dailyLimit" type="number" min="1" max="400" value="20"></label><label class="f">Start at (per day)<input name="rampStart" type="number" min="1" max="100" value="5"></label><label class="f">Add each day<input name="rampStep" type="number" min="0" max="50" value="2"></label></div>
          <label class="f">Signature (added under every email)<textarea name="signature" rows="4" placeholder="Pratham Bansal&#10;Founder, LIFTLINE&#10;liftline.in · WhatsApp +91 ..."></textarea></label>
          <p class="note">Free Gmail inboxes: keep the goal at 20–30 a day. Starting at 5 and adding 2 a day reaches 20 in about a week, which looks natural to Google. Tip: keep this inbox's <b>warmup</b> switched on in Instantly (warmup only, no campaigns there) — it keeps building trust while Social HQ does the sending.</p>
          <div class="row"><button class="btn primary" type="submit">Check login and connect</button></div>
          <p class="note bad" id="ib-err" hidden></p>
        </form></section>`);
    $("#ib-form").onsubmit = async (e) => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(e.target));
      const btn = e.target.querySelector("button[type=submit]");
      btn.disabled = true; btn.textContent = "Checking with Google…";
      try {
        await api("POST", "/api/out/inboxes", f);
        toast("Inbox connected");
        render();
      } catch (err) {
        $("#ib-err").hidden = false; $("#ib-err").textContent = err.message;
        btn.disabled = false; btn.textContent = "Check login and connect";
      }
    };
    $$("[data-edit]").forEach((form) => (form.onsubmit = async (e) => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(form));
      f.rampOn = !!form.rampOn.checked;
      f.restartRamp = !!form.restartRamp.checked;
      if (!f.appPassword) delete f.appPassword;
      try { await api("PATCH", `/api/out/inboxes/${form.dataset.edit}`, f); toast("Saved"); go("#/email-inboxes"); } catch (err) { toast(err.message, true); }
    }));
    $$("[data-pause]").forEach((b) => (b.onclick = async () => {
      try { await api("PATCH", `/api/out/inboxes/${b.dataset.pause}`, { paused: b.dataset.p === "1" && b.textContent === "Pause" }); toast("Saved"); render(); } catch (err) { toast(err.message, true); }
    }));
    $$("[data-test]").forEach((b) => (b.onclick = async () => {
      b.disabled = true;
      try { const r = await api("POST", `/api/out/inboxes/${b.dataset.test}/test`, {}); toast(`Test sent to ${r.to}`); } catch (err) { toast(err.message, true); }
      b.disabled = false;
    }));
    $$("[data-del]").forEach((b) => (b.onclick = async () => {
      if (!confirm(`Remove ${b.dataset.name} from Social HQ? (Its Gmail account isn't touched.)`)) return;
      try { await api("DELETE", `/api/out/inboxes/${b.dataset.del}`); toast("Removed"); render(); } catch (err) { toast(err.message, true); }
    }));
  }

  // ---------- CSV ----------
  function parseTable(text) {
    const src = String(text || "").replace(/^﻿/, "");
    const first = src.split(/\r?\n/)[0] || "";
    const delim = first.includes("\t") ? "\t" : (first.match(/;/g) || []).length > (first.match(/,/g) || []).length ? ";" : ",";
    const rows = [];
    let row = [], cell = "", q = false;
    for (let i = 0; i < src.length; i++) {
      const c = src[i];
      if (q) {
        if (c === '"' && src[i + 1] === '"') { cell += '"'; i++; }
        else if (c === '"') q = false;
        else cell += c;
      } else if (c === '"') q = true;
      else if (c === delim) { row.push(cell); cell = ""; }
      else if (c === "\n" || c === "\r") { if (c === "\r" && src[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
      else cell += c;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    const clean = rows.filter((r) => r.some((x) => String(x).trim()));
    if (!clean.length) return [];
    const head = clean[0].map((x) => x.trim());
    const hasHeader = head.some((x) => /mail/i.test(x));
    if (!hasHeader) return clean.map((r) => ({ email: (r.find((x) => /@/.test(x)) || "").trim() })).filter((r) => r.email);
    return clean.slice(1).map((r) => Object.fromEntries(head.map((k, i) => [k, (r[i] || "").trim()])));
  }

  async function shrinkImage(file) {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type)) return file;
    const img = await createImageBitmap(file).catch(() => null);
    if (!img || img.width <= 900) return file;
    const scale = 900 / img.width;
    const c = document.createElement("canvas");
    c.width = 900; c.height = Math.round(img.height * scale);
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    return await new Promise((res) => c.toBlob((b) => res(b || file), "image/jpeg", 0.85));
  }
  async function uploadImage(file) {
    const small = await shrinkImage(file);
    const res = await fetch("/api/out/image", { method: "POST", headers: { "content-type": small.type || file.type, "x-file-name": file.name }, body: small, credentials: "same-origin" });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || "Upload failed");
    return d.url;
  }

  // ---------- Campaign editor ----------
  async function screenEmailCampaign(q) {
    const id = q.get("id");
    if (!id) return go("#/email");
    const status = q.get("people") || "";
    const [d, ib] = await Promise.all([api("GET", `/api/out/campaigns/${id}${status ? `?status=${status}` : ""}`), api("GET", "/api/out/inboxes")]);
    const C = JSON.parse(JSON.stringify(d.campaign));
    const s = d.summary;
    const st = d.stats;

    const stepHtml = (step, i) => {
      const isP = step.design === "product";
      const prods = (step.products || []);
      while (isP && prods.length < 2) prods.push({ image: "", name: "", text: "", link: "" });
      const warn = (d.warnings?.[i] || []);
      return `<section class="card" data-step="${i}">
        <div class="row between"><h2 style="margin:0">${i === 0 ? "Email 1" : `Follow-up ${i}`}</h2><div class="row" style="gap:6px">${i > 0 ? `<label class="f" style="flex-direction:row;align-items:center;gap:6px">Send <input type="number" min="1" max="60" data-f="delayDays" value="${step.delayDays || 3}" style="width:64px"> days after the previous email</label>` : ""}</div></div>
        <label class="f">Subject${i > 0 ? " (leave empty to reply in the same thread — usually best)" : ""}<input data-f="subject" value="${esc(step.subject)}" maxlength="200" placeholder="${i === 0 ? "e.g. Material lifts for {{company|your warehouse}}" : "Re: (same thread)"}"></label>
        <label class="f">Email<textarea data-f="body" rows="9" maxlength="8000">${esc(step.body)}</textarea></label>
        <div class="row" style="gap:6px;flex-wrap:wrap"><span class="muted small">Insert:</span>${["{{first_name|there}}", "{{company|your company}}", "{{country}}", "{{city}}", "{Hi|Hello}"].map((t) => `<button type="button" class="chip" style="min-height:30px;padding:0 10px" data-ins="${esc(t)}">${esc(t)}</button>`).join("")}</div>
        ${warn.length ? `<div class="note warn small">${warn.map(esc).join("<br>")}</div>` : ""}
        <div class="row" style="gap:10px;flex-wrap:wrap"><label class="f" style="min-width:220px">Look<select data-f="design"><option value="plain" ${!isP ? "selected" : ""}>Plain letter (looks typed — best for first emails)</option><option value="product" ${isP ? "selected" : ""}>Product photos with a button</option></select></label></div>
        ${isP ? `<div class="stack" style="gap:10px;border-top:1px solid var(--line-2);padding-top:10px">
          <p class="note small">Designed emails with photos are more likely to land in Promotions or Spam than plain ones. Best used as a follow-up after a plain first email.</p>
          <div class="grid g-2"><label class="f">Headline (optional)<input data-f="headline" value="${esc(step.headline || "")}" placeholder="Compact electric lifts for warehouses"></label><label class="f">Accent colour<input data-f="color" type="color" value="${esc(step.color || "#e8412c")}" style="height:44px"></label></div>
          <div class="grid g-2"><label class="f">Logo link (optional)<input data-f="logo" value="${esc(step.logo || "")}" placeholder="https://…/logo.png"></label><label class="f">Upload logo<input type="file" accept="image/*" data-up="logo"></label></div>
          ${prods.map((p, j) => `<div class="card tight" data-prod="${j}"><b class="small">Product ${j + 1}</b>
            <div class="grid g-2"><label class="f">Name<input data-p="name" value="${esc(p.name)}" placeholder="Mini Pro"></label><label class="f">One line about it<input data-p="text" value="${esc(p.text)}" placeholder="300 kg portable lifter, one person can move it"></label></div>
            <div class="grid g-2"><label class="f">Picture link<input data-p="image" value="${esc(p.image)}" placeholder="https://…jpg"></label><label class="f">…or upload a picture<input type="file" accept="image/*" data-up="p${j}"></label></div>
            <label class="f">Link when clicked (optional)<input data-p="link" value="${esc(p.link)}" placeholder="https://liftline.in"></label>
            ${p.image ? `<img src="${esc(p.image)}" alt="" style="max-width:160px;border-radius:8px">` : ""}</div>`).join("")}
          ${prods.length < 4 ? `<button class="btn sm" type="button" data-addprod="${i}">+ Add a product</button>` : ""}
          <div class="grid g-2"><label class="f">Button text<input data-f="ctaText" value="${esc(step.ctaText || "")}" placeholder="Get a quote"></label><label class="f">Button link<input data-f="ctaUrl" value="${esc(step.ctaUrl || "")}" placeholder="https://liftline.in"></label></div>
        </div>` : ""}
        <div class="row" style="gap:8px"><button class="btn sm" type="button" data-preview="${i}">Preview</button><button class="btn sm" type="button" data-test="${i}">Send a test to me</button>${i > 0 ? `<button class="btn sm danger" type="button" data-rmstep="${i}">Remove this follow-up</button>` : ""}</div>
        <div data-pv="${i}"></div>
      </section>`;
    };

    const leadRows = d.leads.map((l) => `<tr><td>${esc(l.email)}</td><td>${esc(l.first_name)}</td><td>${esc(l.company)}</td><td>${pill(LEAD_CLS[l.status] || "draft", LEAD_TEXT[l.status] || l.status)}${l.replyLabel ? ` ${pill(LABEL_CLS[l.replyLabel], LABEL[l.replyLabel])}` : ""}</td><td>${l.sent} of ${C.steps.length}</td><td class="small muted">${l.status === "active" && l.nextAt ? `Next ${esc(whenText(l.nextAt))}` : l.lastSentAt ? `Last ${esc(ago(l.lastSentAt))}` : l.status === "active" ? "Waiting to start" : ""}</td><td>${l.status === "active" ? `<button class="btn sm" type="button" data-lpause="${esc(l.id)}">Pause</button>` : l.status === "paused" ? `<button class="btn sm" type="button" data-lgo="${esc(l.id)}">Resume</button>` : ""}<button class="btn sm danger" type="button" data-ldel="${esc(l.id)}">Remove</button></td></tr>`).join("");
    const countChips = [["", `All ${d.total}`], ...Object.entries(d.counts).map(([k, v]) => [k, `${LEAD_TEXT[k] || k} ${v}`])].map(([k, t]) => `<a class="chip ${status === k ? "on" : ""}" style="text-decoration:none" href="#/email-campaign?id=${esc(id)}${k ? `&people=${k}` : ""}">${esc(t)}</a>`).join("");
    const stepStats = C.steps.map((x, i) => `<div class="list-row" style="grid-template-columns:120px minmax(0,1fr) auto"><b class="small">${i === 0 ? "Email 1" : `Follow-up ${i}`}</b><span class="what">${esc(x.subject || "(same thread)")}</span><span>${num(st.steps?.[i] || 0)} sent</span></div>`).join("");
    const inboxChecks = ib.inboxes.length ? ib.inboxes.map((i) => `<label class="check" style="border:1px solid var(--line);border-radius:10px;padding:0 10px"><input type="checkbox" name="inbox" value="${esc(i.id)}" ${C.inboxIds.includes(i.id) ? "checked" : ""}>${esc(i.email)} <span class="muted small">${esc(i.brand || "")} · ${i.limitToday}/day now</span></label>`).join("") : `<p class="note warn">No inbox connected. <a href="#/email-inboxes">Connect one first</a>.</p>`;

    main(`
      <div class="row"><a class="btn sm" href="#/email">← Email</a></div>
      <header class="head"><div style="flex:1 1 320px"><p class="sub">${pill(CAMP_CLS[C.status], CAMP_TEXT[C.status])} ${C.status === "active" ? (s.sendingNow ? "· sending now (inside its hours)" : `· waiting for sending hours (it's ${esc(d.localTime)} there)`) : ""}</p>
        <input id="c-name" value="${esc(C.name)}" style="font-size:24px;font-weight:700;border:0;background:transparent;padding:0;width:100%" aria-label="Campaign name"></div>
        <div class="row">${C.status === "active" ? '<button class="btn orange" type="button" id="c-pause">Pause sending</button>' : '<button class="btn primary" type="button" id="c-start">Save and start sending</button>'}<button class="btn" type="button" id="c-save">Save</button></div></header>
      <section class="grid g-kpi">${kpi("People", num(s.leads), `${num(s.waiting)} still in sequence`)}${kpi("Sent", num(s.sent), `${num(s.sentToday)} today`)}${kpi("Replies", num(s.replied), `${rate(s.replied, s.contacted)} of ${num(s.contacted)} people emailed`)}${kpi("Interested", num(s.interested), "")}${kpi("Bounced", num(s.bounced), rate(s.bounced, s.sent))}</section>
      <div id="steps" class="stack" style="gap:14px">${C.steps.map(stepHtml).join("")}</div>
      ${C.steps.length < 8 ? '<button class="btn" type="button" id="add-step" style="align-self:flex-start">+ Add a follow-up</button>' : ""}
      <section class="card"><h2>Who sends, and when</h2>
        <div class="stack" style="gap:6px"><b style="font-size:12px;color:var(--ink-2)">Send from (follow-ups always go from the same inbox as the first email)</b><div class="row">${inboxChecks}</div></div>
        <div class="grid g-2"><label class="f">Brand<input id="c-brand" value="${esc(C.brand || "")}" list="brands2"><datalist id="brands2"><option>LIFTLINE</option><option>Coinwise Kids</option></datalist></label>
          <label class="f">Recipients' time zone<select id="c-tz">${TZS.map(([z, n]) => `<option value="${z}" ${C.timezone === z ? "selected" : ""}>${esc(n)} (${z})</option>`).join("")}${TZS.some(([z]) => z === C.timezone) ? "" : `<option value="${esc(C.timezone)}" selected>${esc(C.timezone)}</option>`}</select></label></div>
        <div class="row" style="gap:6px"><b style="font-size:12px;color:var(--ink-2);margin-right:6px">Days</b>${DAYS.map(([n, l]) => `<label class="chip ${C.days.includes(n) ? "on" : ""}"><input type="checkbox" data-day="${n}" ${C.days.includes(n) ? "checked" : ""} style="display:none">${l}</label>`).join("")}</div>
        <div class="grid g-3"><label class="f">From (their time)<select id="c-start-h">${Array.from({ length: 24 }, (_, hh) => `<option value="${hh}" ${C.startHour === hh ? "selected" : ""}>${String(hh).padStart(2, "0")}:00</option>`).join("")}</select></label><label class="f">Until<select id="c-end-h">${Array.from({ length: 24 }, (_, hh) => hh + 1).map((hh) => `<option value="${hh}" ${C.endHour === hh ? "selected" : ""}>${hh === 24 ? "24:00 (midnight)" : `${String(hh).padStart(2, "0")}:00`}</option>`).join("")}</select></label><label class="f">Max per day for this campaign (0 = only inbox limits)<input id="c-cap" type="number" min="0" max="2000" value="${C.dailyCap || 0}"></label></div>
        <label class="f">Last line of every email (lets people opt out politely)<input id="c-opt" value="${esc(C.optOutLine || "")}" maxlength="300"></label>
        <label class="check"><input type="checkbox" id="c-unsub" ${C.unsubHeader !== false ? "checked" : ""}> Add Gmail's "Unsubscribe" button (fewer spam reports)</label>
        <label class="check"><input type="checkbox" id="c-skip" ${C.skipOtherCampaigns !== false ? "checked" : ""}> Skip people already in another campaign</label>
        <label class="check"><input type="checkbox" id="c-clicks" ${C.trackClicks ? "checked" : ""}> Count link clicks (changes links to go through Social HQ; can slightly hurt delivery)</label>
      </section>
      <section class="card"><div class="row between"><h2>People</h2><span class="muted small">${num(d.total)} in this campaign</span></div>
        <p class="muted small">Upload a CSV or paste rows from Excel / Google Sheets with a header row. Needs an <b>email</b> column; first name, company, country, city, website and any other column become {{fields}} you can use in the emails. Duplicates, the do-not-email list, people in other campaigns and companies whose email can't receive mail are skipped.</p>
        <div class="row" style="gap:10px;flex-wrap:wrap"><input type="file" id="lead-file" accept=".csv,.txt,.tsv,text/csv"><button class="btn sm" type="button" id="lead-paste-btn">Paste instead</button></div>
        <textarea id="lead-paste" rows="5" hidden placeholder="email,first_name,company,country&#10;ahmed@gulflogistics.ae,Ahmed,Gulf Logistics,UAE"></textarea>
        <div id="lead-prev"></div>
        <div class="row" style="gap:6px;flex-wrap:wrap">${countChips}</div>
        ${d.leads.length ? `<div class="tbl"><table><thead><tr><th>Email</th><th>Name</th><th>Company</th><th>Status</th><th>Emails sent</th><th></th><th></th></tr></thead><tbody>${leadRows}</tbody></table></div>${d.total > d.leads.length ? `<p class="muted small">Showing ${d.leads.length} of ${d.total}.</p>` : ""}` : '<p class="muted">No people yet.</p>'}
      </section>
      <section class="card"><h2>Results by email</h2>${stepStats}<p class="muted small">Replies: ${num(st.replied || 0)} · Interested: ${num(st.interested || 0)} · Unsubscribed: ${num(st.unsubscribed || 0)} · Bounced: ${num(st.bounced || 0)}${C.trackClicks ? ` · Link clicks: ${num(st.clicked || 0)}` : ""}</p></section>
      <section class="card"><h2>Danger zone</h2><div class="row"><button class="btn danger" type="button" id="c-del">Delete this campaign</button><span class="muted small">Pause it first. Replies already received stay in Replies.</span></div></section>`);

    // ----- read the form back into C -----
    function readForm() {
      C.name = $("#c-name").value.trim() || "Untitled campaign";
      C.brand = $("#c-brand").value.trim();
      C.timezone = $("#c-tz").value;
      C.startHour = Number($("#c-start-h").value);
      C.endHour = Number($("#c-end-h").value);
      C.dailyCap = Number($("#c-cap").value) || 0;
      C.optOutLine = $("#c-opt").value;
      C.unsubHeader = $("#c-unsub").checked;
      C.skipOtherCampaigns = $("#c-skip").checked;
      C.trackClicks = $("#c-clicks").checked;
      C.days = $$("[data-day]").filter((x) => x.checked).map((x) => Number(x.dataset.day));
      C.inboxIds = $$("input[name=inbox]").filter((x) => x.checked).map((x) => x.value);
      $$("[data-step]").forEach((sec) => {
        const i = Number(sec.dataset.step);
        const stp = C.steps[i];
        $$("[data-f]", sec).forEach((el) => { stp[el.dataset.f] = el.type === "number" ? Number(el.value) : el.value; });
        const prods = $$("[data-prod]", sec).map((p) => Object.fromEntries($$("[data-p]", p).map((el) => [el.dataset.p, el.value.trim()])));
        if (prods.length) stp.products = prods.filter((p) => p.image || p.name);
      });
      return C;
    }
    async function save(quiet = false) {
      readForm();
      const r = await api("PUT", `/api/out/campaigns/${id}`, { name: C.name, brand: C.brand, inboxIds: C.inboxIds, steps: C.steps, timezone: C.timezone, days: C.days, startHour: C.startHour, endHour: C.endHour, dailyCap: C.dailyCap, optOutLine: C.optOutLine, unsubHeader: C.unsubHeader, skipOtherCampaigns: C.skipOtherCampaigns, trackClicks: C.trackClicks });
      Object.assign(C, r.campaign);
      if (!quiet) toast("Saved");
      return r;
    }
    const redraw = async () => { await save(true); render(); };

    $("#c-save").onclick = async () => { try { await save(); render(); } catch (e) { toast(e.message, true); } };
    if ($("#c-start")) $("#c-start").onclick = async () => {
      try {
        await save(true);
        if (!d.total && !confirm("There are no people in this campaign yet. Start anyway? (Emails go out as soon as you add people.)")) return;
        await api("POST", `/api/out/campaigns/${id}/status`, { status: "active" });
        toast("Started — emails go out slowly within the sending hours");
        render();
      } catch (e) { toast(e.message, true); }
    };
    if ($("#c-pause")) $("#c-pause").onclick = async () => { try { await save(true); await api("POST", `/api/out/campaigns/${id}/status`, { status: "paused" }); toast("Paused"); render(); } catch (e) { toast(e.message, true); } };
    $("#c-del").onclick = async () => { if (!confirm(`Delete “${C.name}” and its list of people?`)) return; try { await api("DELETE", `/api/out/campaigns/${id}`); toast("Deleted"); go("#/email"); } catch (e) { toast(e.message, true); } };
    $$("[data-day]").forEach((x) => (x.onchange = () => x.parentElement.classList.toggle("on", x.checked)));
    if ($("#add-step")) $("#add-step").onclick = async () => { readForm(); C.steps.push({ subject: "", body: "Hi {{first_name|there}},\n\n", delayDays: 3, design: "plain", products: [] }); await redraw(); };
    $$("[data-rmstep]").forEach((b) => (b.onclick = async () => { if (!confirm("Remove this follow-up?")) return; readForm(); C.steps.splice(Number(b.dataset.rmstep), 1); await redraw(); }));
    $$("[data-addprod]").forEach((b) => (b.onclick = async () => { readForm(); const stp = C.steps[Number(b.dataset.addprod)]; stp.products = [...(stp.products || []), { image: "", name: "New product", text: "", link: "" }]; await redraw(); }));
    $$('[data-f="design"]').forEach((sel) => (sel.onchange = redraw));
    $$("[data-ins]").forEach((b) => (b.onclick = () => {
      const ta = $('[data-f="body"]', b.closest("[data-step]"));
      const pos = ta.selectionStart ?? ta.value.length;
      ta.value = ta.value.slice(0, pos) + b.dataset.ins + ta.value.slice(ta.selectionEnd ?? pos);
      ta.focus();
    }));
    $$("[data-up]").forEach((inp) => (inp.onchange = async () => {
      const file = inp.files?.[0];
      if (!file) return;
      try {
        toast("Uploading picture…");
        const url = await uploadImage(file);
        const sec = inp.closest("[data-step]");
        if (inp.dataset.up === "logo") $('[data-f="logo"]', sec).value = url;
        else $('[data-p="image"]', $(`[data-prod="${inp.dataset.up.slice(1)}"]`, sec)).value = url;
        await redraw();
      } catch (e) { toast(e.message, true); }
    }));
    $$("[data-preview]").forEach((b) => (b.onclick = async () => {
      readForm();
      const i = Number(b.dataset.preview);
      try {
        const r = await api("POST", `/api/out/campaigns/${id}/preview`, { step: i, campaign: { steps: C.steps, optOutLine: C.optOutLine, inboxIds: C.inboxIds, trackClicks: C.trackClicks } });
        const box = $(`[data-pv="${i}"]`);
        box.innerHTML = `<div class="card tight" style="background:var(--ground)"><div class="small"><b>From:</b> ${esc(r.from)}<br><b>Subject:</b> ${esc(r.subject)}</div>${r.warnings.length ? `<div class="note warn small">${r.warnings.map(esc).join("<br>")}</div>` : ""}<iframe sandbox="" title="Email preview" style="width:100%;height:520px;border:1px solid var(--line);border-radius:10px;background:#fff"></iframe><p class="muted small">Shown for a sample person (Rahul at Sample Logistics).</p></div>`;
        $("iframe", box).srcdoc = r.html;
      } catch (e) { toast(e.message, true); }
    }));
    $$("[data-test]").forEach((b) => (b.onclick = async () => {
      try {
        await save(true);
        const s2 = await api("GET", "/api/out/settings");
        const to = prompt("Send the test to:", s2.summaryTo || "");
        if (!to) return;
        const r = await api("POST", `/api/out/campaigns/${id}/test`, { step: Number(b.dataset.test), to });
        toast(`Test sent from ${r.from}`);
      } catch (e) { toast(e.message, true); }
    }));
    // people
    let parsed = [];
    const showPrev = () => {
      const cols = parsed.length ? Object.keys(parsed[0]) : [];
      $("#lead-prev").innerHTML = parsed.length ? `<div class="note good">Found <b>${parsed.length}</b> rows · columns: ${cols.map(esc).join(", ")}</div><div class="row"><button class="btn primary" type="button" id="lead-add">Add ${parsed.length} people</button><button class="btn" type="button" id="lead-cancel">Cancel</button></div>` : `<p class="note warn">No rows with an email address found.</p>`;
      if ($("#lead-cancel")) $("#lead-cancel").onclick = () => { parsed = []; $("#lead-prev").innerHTML = ""; };
      if ($("#lead-add")) $("#lead-add").onclick = async (e) => {
        e.target.disabled = true; e.target.textContent = "Checking addresses…";
        try {
          let tot = { added: 0, duplicates: 0, suppressed: 0, invalid: 0, inOtherCampaign: 0, noMailServer: 0, skipped: [] };
          for (let i = 0; i < parsed.length; i += 500) {
            const r = await api("POST", `/api/out/campaigns/${id}/leads`, { leads: parsed.slice(i, i + 500) });
            for (const k of Object.keys(tot)) tot[k] = Array.isArray(tot[k]) ? tot[k].concat(r[k] || []) : tot[k] + (r[k] || 0);
          }
          const msg = `Added ${tot.added}. Skipped: ${tot.duplicates} duplicates, ${tot.invalid} invalid, ${tot.suppressed} on the do-not-email list, ${tot.inOtherCampaign} in another campaign, ${tot.noMailServer} whose company can't receive email.`;
          alert(msg + (tot.skipped.length ? `\n\nExamples:\n${tot.skipped.slice(0, 12).map((x) => `${x.email}: ${x.why}`).join("\n")}` : ""));
          render();
        } catch (err) { toast(err.message, true); e.target.disabled = false; }
      };
    };
    $("#lead-file").onchange = async (e) => { const f = e.target.files?.[0]; if (!f) return; parsed = parseTable(await f.text()); showPrev(); };
    $("#lead-paste-btn").onclick = () => { const ta = $("#lead-paste"); ta.hidden = false; ta.focus(); ta.oninput = () => { parsed = parseTable(ta.value); if (parsed.length) showPrev(); }; };
    $$("[data-ldel]").forEach((b) => (b.onclick = async () => { if (!confirm("Remove this person from the campaign?")) return; await api("DELETE", `/api/out/campaigns/${id}/leads/${b.dataset.ldel}`); render(); }));
    $$("[data-lpause]").forEach((b) => (b.onclick = async () => { await api("POST", `/api/out/campaigns/${id}/leads/${b.dataset.lpause}`, { status: "paused" }); render(); }));
    $$("[data-lgo]").forEach((b) => (b.onclick = async () => { try { await api("POST", `/api/out/campaigns/${id}/leads/${b.dataset.lgo}`, { status: "active" }); render(); } catch (e) { toast(e.message, true); } }));
  }

  // ---------- Replies ----------
  async function screenEmailReplies(q) {
    const filter = q.get("f") || "open";
    const sel = q.get("id");
    const params = filter === "open" ? "?open=1" : filter === "all" ? "" : `?label=${filter}`;
    const d = await api("GET", `/api/out/replies${params}`);
    let list = d.replies;
    const link = (f) => `#/email-replies?f=${f}`;
    const tabs = [["open", "To answer"], ["interested", "Interested"], ["question", "Questions"], ["not_now", "Not now"], ["all", "All"], ["not_interested", "Not interested"], ["unsubscribe", "Unsubscribed"], ["ooo", "Out of office"], ["bounce", "Bounced"]];
    const cur = sel ? (list.find((r) => r.key === sel) || (await api("GET", `/api/out/replies/${encodeURIComponent(sel)}`).then((x) => x.reply).catch(() => null))) : null;
    const rowsHtml = list.map((r) => `<a class="list-row" style="grid-template-columns:minmax(0,1fr) auto;text-decoration:none;color:inherit;${cur?.key === r.key ? "background:var(--blue-soft);border-radius:10px;padding-left:8px" : ""}" href="#/email-replies?f=${filter}&id=${encodeURIComponent(r.key)}"><div style="min-width:0"><b style="font-size:14px">${esc(r.company || r.fromName || r.from)}</b> <span class="muted small">${esc(ago(r.at))}</span><div class="what">${esc(r.fresh)}</div><div class="muted small">${esc(r.campaignName)}${r.handled ? " · answered" : ""}</div></div>${pill(LABEL_CLS[r.label], LABEL[r.label])}</a>`).join("");
    const detail = cur ? `<section class="card" id="rep-detail">
        <div class="row between"><div class="stack" style="gap:2px"><b style="font-size:16px">${esc(cur.fromName || cur.leadName || cur.from)}</b><span class="muted small">${esc(cur.from)}${cur.company ? ` · ${esc(cur.company)}` : ""}</span><span class="muted small">${esc(cur.campaignName)} · to ${esc(cur.inboxEmail)} · ${esc(whenText(cur.at))}</span></div>
          <label class="f" style="min-width:170px">Label<select id="rep-label">${Object.entries(LABEL).map(([k, t]) => `<option value="${k}" ${cur.label === k ? "selected" : ""}>${t}</option>`).join("")}</select></label></div>
        ${cur.by === "ai" && cur.reason ? `<p class="muted small">Sorted by AI: ${esc(cur.reason)}</p>` : ""}
        <div class="card tight" style="background:var(--ground)"><b class="small">${esc(cur.subject)}</b><div style="white-space:pre-wrap;font-size:14px;line-height:1.55">${esc(cur.fresh)}</div></div>
        ${cur.text && cur.text.trim() !== cur.fresh.trim() ? `<details><summary class="muted small" style="cursor:pointer">Show the full email with earlier messages</summary><div style="white-space:pre-wrap;font-size:13px;color:var(--quiet)">${esc(cur.text)}</div></details>` : ""}
        ${(cur.answers || []).map((a) => `<div class="cm-reply" style="background:var(--green-soft)"><span class="muted small">You answered ${esc(ago(a.at))}</span><div class="cm-text" style="white-space:pre-wrap">${esc(a.text)}</div></div>`).join("")}
        ${cur.suggestedReply ? `<div class="note good small"><b>Suggested answer:</b><div style="white-space:pre-wrap">${esc(cur.suggestedReply)}</div><button class="btn sm" type="button" id="use-sugg" style="margin-top:6px">Use it</button></div>` : ""}
        ${cur.label !== "bounce" ? `<label class="f">Your answer (goes in the same email thread from ${esc(cur.inboxEmail)})<textarea id="rep-text" rows="6" placeholder="Hi ${esc((cur.fromName || "").split(" ")[0] || "there")}, thanks for your reply…"></textarea></label>
        <div class="row"><button class="btn primary" type="button" id="rep-send">Send answer</button><button class="btn" type="button" id="rep-done">${cur.handled ? "Mark as not answered" : "Mark as answered (no email)"}</button>${cur.from ? `<a class="btn" href="https://wa.me/?text=${encodeURIComponent(`${cur.fromName || cur.from}: ${cur.fresh.slice(0, 300)}`)}" target="_blank" rel="noopener">Share on WhatsApp</a>` : ""}</div>` : ""}
      </section>` : `<section class="card"><p class="muted">Pick a reply to read and answer it.</p></section>`;
    main(`
      <header class="head"><div><p class="sub">Every reply from every inbox, sorted for you</p><h1>Email · Replies</h1></div><div class="row">${sub("/email-replies")}</div></header>
      <div class="row" style="gap:6px;flex-wrap:wrap">${tabs.map(([k, t]) => `<a class="chip ${filter === k ? "on" : ""}" style="text-decoration:none" href="${link(k)}">${esc(t)}</a>`).join("")}</div>
      <div class="grid g-2" style="align-items:start"><section class="card">${rowsHtml || '<p class="muted">Nothing here.</p>'}</section>${detail}</div>`);
    if (!cur) return;
    if (sel && window.innerWidth < 800) $("#rep-detail")?.scrollIntoView({ behavior: "smooth" });
    $("#rep-label").onchange = async (e) => { try { await api("POST", `/api/out/replies/${encodeURIComponent(cur.key)}`, { label: e.target.value }); toast("Label saved"); render(); } catch (err) { toast(err.message, true); } };
    if ($("#use-sugg")) $("#use-sugg").onclick = () => { $("#rep-text").value = cur.suggestedReply; $("#rep-text").focus(); };
    if ($("#rep-send")) $("#rep-send").onclick = async (e) => {
      const text = $("#rep-text").value.trim();
      if (!text) return toast("Write your answer first", true);
      if (!confirm(`Send this answer to ${cur.from}?`)) return;
      e.target.disabled = true;
      try { await api("POST", `/api/out/replies/${encodeURIComponent(cur.key)}/send`, { text }); toast("Answer sent"); render(); } catch (err) { toast(err.message, true); e.target.disabled = false; }
    };
    if ($("#rep-done")) $("#rep-done").onclick = async () => { await api("POST", `/api/out/replies/${encodeURIComponent(cur.key)}`, { handled: !cur.handled }); render(); };
  }

  // ---------- Settings ----------
  async function screenEmailSettings() {
    const [s, sup] = await Promise.all([api("GET", "/api/out/settings"), api("GET", "/api/out/suppress")]);
    main(`
      <header class="head"><div><p class="sub">Daily summary, AI reply sorting and the do-not-email list</p><h1>Email · Settings</h1></div><div class="row">${sub("/email-settings")}</div></header>
      <section class="card"><h2>Daily summary and alerts</h2>
        <form class="stack" id="set-form">
          <label class="check"><input type="checkbox" name="summaryOn" ${s.summaryOn ? "checked" : ""}> Email me a summary once a day (sent from one of your inboxes, plus a phone notification)</label>
          <div class="grid g-2"><label class="f">Send it to<input name="summaryTo" type="email" value="${esc(s.summaryTo)}"></label><label class="f">At (India time)<select name="summaryHour">${Array.from({ length: 24 }, (_, hh) => `<option value="${hh}" ${s.summaryHour === hh ? "selected" : ""}>${String(hh).padStart(2, "0")}:00</option>`).join("")}</select></label></div>
          <label class="check"><input type="checkbox" name="alertOnInterested" ${s.alertOnInterested ? "checked" : ""}> Tell me straight away when someone is interested or asks a question (uses the alert channels in Settings: WhatsApp, phone, email)</label>
          <h2 style="margin-top:8px">AI reply sorting</h2>
          <p class="muted small">Replies are always sorted by simple rules for free. With your own Anthropic (Claude) API key, AI checks each reply and writes a suggested answer for interested people and questions. Cost is tiny: a few paise per reply.</p>
          <label class="f">Anthropic API key ${s.hasAiKey ? pill("ok", "Saved") : pill("draft", "Not set")}<input name="aiKey" type="password" autocomplete="off" placeholder="${s.hasAiKey ? "Leave empty to keep the saved key" : "sk-ant-…"}"></label>
          ${s.hasAiKey ? '<label class="check"><input type="checkbox" name="removeKey"> Remove the saved key</label>' : ""}
          <div class="row"><button class="btn primary" type="submit">Save</button></div>
        </form></section>
      <section class="card"><div class="row between"><h2>Do-not-email list</h2><span class="muted small">${num(sup.total)} entries</span></div>
        <p class="muted small">People here are never emailed by any campaign. Bounces, unsubscribes and "not interested" replies are added by themselves. Add whole companies with their domain (e.g. <b>competitor.com</b>).</p>
        <form class="row" id="sup-form"><input name="values" placeholder="emails or domains, comma between them" style="flex:1 1 260px" required><button class="btn" type="submit">Add</button></form>
        ${sup.rows.slice(0, 300).map((r) => `<div class="list-row" style="grid-template-columns:minmax(0,1fr) auto auto"><span class="small"><b>${esc(r.value)}</b>${r.domain ? " (whole domain)" : ""}</span><span class="muted small">${esc(r.reason || "")} · ${esc(r.at ? ago(r.at) : "")}</span><button class="btn sm" type="button" data-unsup="${esc(r.value)}">Remove</button></div>`).join("") || '<p class="muted">Empty.</p>'}
      </section>`);
    $("#set-form").onsubmit = async (e) => {
      e.preventDefault();
      const f = e.target;
      const body = { summaryOn: f.summaryOn.checked, summaryTo: f.summaryTo.value, summaryHour: Number(f.summaryHour.value), alertOnInterested: f.alertOnInterested.checked };
      if (f.aiKey.value.trim()) body.aiKey = f.aiKey.value.trim();
      if (f.removeKey?.checked) body.aiKey = "";
      try { await api("PUT", "/api/out/settings", body); toast("Saved"); render(); } catch (err) { toast(err.message, true); }
    };
    $("#sup-form").onsubmit = async (e) => {
      e.preventDefault();
      try { const r = await api("POST", "/api/out/suppress", { values: e.target.values.value }); toast(`Added ${r.added}`); render(); } catch (err) { toast(err.message, true); }
    };
    $$("[data-unsup]").forEach((b) => (b.onclick = async () => { await api("DELETE", `/api/out/suppress/${encodeURIComponent(b.dataset.unsup)}`); render(); }));
  }

  return {
    "/email": screenEmail,
    "/email-inboxes": screenEmailInboxes,
    "/email-campaign": screenEmailCampaign,
    "/email-replies": screenEmailReplies,
    "/email-settings": screenEmailSettings,
  };
}
