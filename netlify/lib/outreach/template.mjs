// Turns a campaign email + one person into the real email: fills {{first_name}} etc., picks
// {random|word|choices}, and builds the plain-text and HTML versions (plain letter or product photos).

import { sign } from "../crypto.mjs";

const escHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// A stable random choice per person + email, so a preview and the real send match.
function seeded(seed) {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  };
}

export function leadVars(lead = {}) {
  const v = { ...(lead.vars || {}) };
  for (const k of ["email", "first_name", "last_name", "name", "company", "title", "country", "city", "website", "phone"]) if (lead[k]) v[k] = lead[k];
  if (!v.first_name && v.name) v.first_name = String(v.name).split(/\s+/)[0];
  if (v.company) v.company = String(v.company).replace(/\s+(pvt\.?|private)?\s*(ltd\.?|limited|llc|inc\.?|gmbh|llp)\.?$/i, "").trim() || v.company;
  return v;
}

// {{first_name|there}} → value or fallback. Unknown names with no fallback become "".
export function fillVars(text, vars) {
  return String(text || "").replace(/\{\{\s*([a-zA-Z0-9_ ]+?)\s*(?:\|\s*([^}]*?)\s*)?\}\}/g, (_, k, fb) => {
    const key = k.trim().toLowerCase().replace(/\s+/g, "_");
    const val = vars[key];
    return val !== undefined && val !== null && String(val).trim() !== "" ? String(val) : fb ?? "";
  });
}

// {Hi|Hello|Hey} → one of them (nested allowed). Skips {{...}} which fillVars already handled.
export function spin(text, rnd) {
  let s = String(text || "");
  for (let guard = 0; guard < 50; guard++) {
    const m = s.match(/\{([^{}]*\|[^{}]*)\}/);
    if (!m) break;
    const opts = m[1].split("|");
    s = s.slice(0, m.index) + opts[Math.floor(rnd() * opts.length)] + s.slice(m.index + m[0].length);
  }
  return s;
}

export function renderText(text, lead, seed) {
  const rnd = seeded(seed);
  return spin(fillVars(text, leadVars(lead)), rnd);
}

// Words that often trip spam filters in cold email. Shown as a warning in the editor.
const SPAMMY = ["free", "guarantee", "100%", "act now", "limited time", "click here", "buy now", "urgent", "winner", "cash", "discount", "offer expires", "risk-free", "no obligation", "best price", "cheap", "!!!", "$$$"];
export function spamCheck(subject = "", body = "") {
  const s = `${subject} ${body}`.toLowerCase();
  const words = SPAMMY.filter((w) => s.includes(w));
  const links = (body.match(/https?:\/\//g) || []).length;
  const warnings = [];
  if (words.length) warnings.push(`Words that can trigger spam filters: ${words.join(", ")}`);
  if (links > 2) warnings.push(`${links} links: keep cold emails to 1–2 links`);
  if (/[A-Z]{6,}/.test(subject)) warnings.push("Subject has a long ALL-CAPS word");
  if (subject.length > 70) warnings.push("Subject is long: under 50 characters reads better on phones");
  if (body.length > 1800) warnings.push("Email is long: cold emails work best under about 150 words");
  return warnings;
}

function textToHtml(text) {
  const linked = escHtml(text).replace(/(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g, '<a href="$1" style="color:#1b5fa8">$1</a>');
  return linked.split(/\n{2,}/).map((p) => `<p style="margin:0 0 14px 0">${p.replace(/\n/g, "<br>")}</p>`).join("");
}

function htmlToText(html) {
  return String(html || "").replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\n{3,}/g, "\n\n").trim();
}

function wrapLink(url, ctx) {
  if (!ctx.trackClicks || !ctx.siteUrl || !/^https?:\/\//.test(url)) return url;
  const t = sign({ u: url, c: ctx.campaignId, l: ctx.leadId }, "out-click");
  return `${ctx.siteUrl}/api/out/c/${t}`;
}

export function unsubUrl(ctx) {
  if (!ctx.siteUrl) return "";
  return `${ctx.siteUrl}/api/out/u/${sign({ e: ctx.email, c: ctx.campaignId }, "out-unsub")}`;
}

// step: campaign step; lead: person; ctx: { siteUrl, campaignId, leadId, email, inbox, stepIndex, optOutLine, trackClicks, firstSubject }
export function buildEmail(step, lead, ctx) {
  const seed = `${ctx.campaignId}:${ctx.leadId || lead.email}:${ctx.stepIndex}`;
  const r = (t) => renderText(t, lead, seed);
  let subject = r(step.subject).trim();
  const followUp = ctx.stepIndex > 0;
  if (!subject && followUp && ctx.firstSubject) subject = /^re:/i.test(ctx.firstSubject) ? ctx.firstSubject : `Re: ${ctx.firstSubject}`;
  if (!subject) subject = "Quick question";
  let body = r(step.body).replace(/\r/g, "").trim();
  const sig = r(ctx.inbox?.signature || "").replace(/\r/g, "").trim();
  const opt = (ctx.optOutLine || "").trim();

  // Plain letter
  const textParts = [body];
  if (step.design === "product" && step.products?.length) {
    for (const p of step.products) textParts.push(`• ${r(p.name)}${p.text ? ` – ${r(p.text)}` : ""}${p.link ? `\n  ${p.link}` : ""}`);
    if (step.ctaText && step.ctaUrl) textParts.push(`${r(step.ctaText)}: ${step.ctaUrl}`);
  }
  if (sig) textParts.push(sig);
  if (opt) textParts.push(opt);
  const text = textParts.filter(Boolean).join("\n\n");

  const linkify = (h) => h.replace(/href="(https?:\/\/[^"]+)"/g, (_, u) => `href="${escHtml(wrapLink(u.replace(/&amp;/g, "&"), ctx))}"`);
  const font = "font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#1f2430";
  let html;
  if (step.design !== "product") {
    // Looks like a normal typed email: no colours, no images.
    html = `<div style="${font}">${textToHtml(body)}${sig ? `<div style="margin-top:6px">${textToHtml(sig)}</div>` : ""}${opt ? `<p style="margin:18px 0 0 0;font-size:12px;color:#8a909c">${escHtml(opt)}</p>` : ""}</div>`;
  } else {
    const color = step.color || "#e8412c";
    const cards = (step.products || []).map((p) => {
      const name = escHtml(r(p.name));
      const img = p.image ? `<img src="${escHtml(p.image)}" alt="${name}" width="260" style="display:block;width:100%;max-width:260px;height:auto;border-radius:8px;border:0" />` : "";
      const inner = `${img}<div style="font-weight:bold;font-size:15px;margin:10px 0 4px 0;color:#1f2430">${name}</div><div style="font-size:13px;color:#5b6170;line-height:1.45">${escHtml(r(p.text))}</div>`;
      return `<td valign="top" width="50%" style="padding:8px;font-family:Arial,Helvetica,sans-serif">${p.link ? `<a href="${escHtml(p.link)}" style="text-decoration:none;color:inherit">${inner}</a>` : inner}</td>`;
    });
    const rows = [];
    for (let i = 0; i < cards.length; i += 2) rows.push(`<tr>${cards[i]}${cards[i + 1] || '<td width="50%"></td>'}</tr>`);
    const cta = step.ctaText && step.ctaUrl ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:16px 0 4px 0"><tr><td style="background:${color};border-radius:8px"><a href="${escHtml(step.ctaUrl)}" style="display:inline-block;padding:12px 22px;color:#ffffff;font-weight:bold;font-size:15px;text-decoration:none;font-family:Arial,Helvetica,sans-serif">${escHtml(r(step.ctaText))}</a></td></tr></table>` : "";
    html = `<div style="background:#f4f5f7;padding:18px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:10px;border-top:4px solid ${color}"><tr><td style="padding:22px 22px 8px 22px;${font}">
${step.logo ? `<img src="${escHtml(step.logo)}" alt="" height="36" style="height:36px;width:auto;display:block;margin-bottom:14px;border:0" />` : ""}
${step.headline ? `<div style="font-size:20px;font-weight:bold;margin:0 0 12px 0;color:#1f2430">${escHtml(r(step.headline))}</div>` : ""}
${textToHtml(body)}
</td></tr>${rows.length ? `<tr><td style="padding:0 14px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows.join("")}</table></td></tr>` : ""}
<tr><td style="padding:4px 22px 22px 22px;${font}">${cta}${sig ? `<div style="margin-top:14px">${textToHtml(sig)}</div>` : ""}${opt ? `<p style="margin:16px 0 0 0;font-size:12px;color:#8a909c">${escHtml(opt)}</p>` : ""}</td></tr></table></div>`;
  }
  html = linkify(html);
  return { subject, text: ctx.trackClicks ? text.replace(/https?:\/\/[^\s]+/g, (u) => wrapLink(u, ctx)) : text, html };
}

export { htmlToText, escHtml };
