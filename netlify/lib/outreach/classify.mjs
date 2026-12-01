// Sorting replies: interested / question / not now / not interested / unsubscribe / out of office / bounced / other.
// Rules always run (free). If an AI key is saved in Email settings, Claude double-checks the rules' answer
// and also writes a suggested reply for interested people and questions.

import { LABELS } from "./data.mjs";

let aiImpl = null;
export function _setAiImpl(f) { aiImpl = f; }

export function isBounce(m) {
  const from = String(m.from || "").toLowerCase();
  const subj = String(m.subject || "").toLowerCase();
  return /mailer-daemon|postmaster|mail delivery subsystem/.test(from + " " + String(m.fromName || "").toLowerCase()) ||
    /delivery status notification \(failure\)|undeliverable|undelivered mail|returned mail|delivery has failed|mail delivery failed|failure notice|address not found/.test(subj) ||
    (m.failedRecipients || []).length > 0;
}

export function isAutoReply(m) {
  const subj = String(m.subject || "").toLowerCase();
  const auto = String(m.autoSubmitted || "").toLowerCase();
  if (auto && auto !== "no") return true;
  if (/^(auto|bulk|junk)$/i.test(String(m.precedence || "").trim())) return true;
  return /out of (the )?office|automatic reply|auto[- ]?reply|autoreply|on (annual )?leave|on vacation|away from (the )?office|abwesenheit|absence|ooo\b/.test(subj);
}

const RULES = [
  ["unsubscribe", /\b(unsubscribe|unsubcribe|remove me|remove us|take me off|take us off|stop (emailing|sending|mailing)|don'?t (email|contact|mail) (me|us)|do not (email|contact|mail)|opt[ -]?out|no more emails|delete my (email|data))\b/i],
  ["not_interested", /\b(not interested|no thanks|no thank you|not relevant|not for us|we (are|'re) not looking|don'?t need|do not need|no requirement|no need|we already have (a )?(supplier|vendor)|not at this (time|stage)|please don'?t|no,? thanks)\b/i],
  ["not_now", /\b(not (right )?now|maybe later|later this year|next (month|quarter|year)|after (diwali|the holidays|new year)|in a few (months|weeks)|reach out (again )?(later|in)|follow up (later|in)|get back to you (later|after)|busy (right now|at the moment)|currently not)\b/i],
  ["interested", /\b(interested|send (me |us )?(the |your )?(details|catalog(ue)?|brochure|price ?list|prices|quotation|quote|specs?|information|info|more)|share (the |your )?(details|catalog(ue)?|brochure|price|quotation|quote|specs?)|price|pricing|cost|rate|rates|quotation|quote|moq|sample|demo|call me|call us|whatsapp|let'?s (talk|connect|discuss|have a call)|schedule a call|book a call|distributor(ship)?|dealership|dealer|agency|exclusive|tell me more|sounds (good|interesting)|yes,? please|kitna|kya rate)\b/i],
];

export function ruleLabel(m, fresh = "") {
  if (isBounce(m)) return { label: "bounce", by: "rules" };
  if (isAutoReply(m)) return { label: "ooo", by: "rules" };
  const t = `${m.subject || ""}\n${fresh || m.text || ""}`.slice(0, 4000);
  for (const [label, re] of RULES) if (re.test(t)) return { label, by: "rules" };
  if (/\?/.test(fresh || "")) return { label: "question", by: "rules" };
  return { label: "other", by: "rules" };
}

async function askClaude({ key, model, prompt }) {
  if (aiImpl) return aiImpl({ key, model, prompt });
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model, max_tokens: 500, messages: [{ role: "user", content: prompt }] }),
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(d?.error?.message || `AI answered ${res.status}`);
  return (d.content || []).map((c) => c.text || "").join("");
}

// m: parsed email; fresh: the new part of the reply; context: { brand, ourEmail, firstSubject, company }
export async function classifyReply(m, fresh, { settings, context = {} } = {}) {
  const base = ruleLabel(m, fresh);
  if (base.label === "bounce" || base.label === "ooo") return base;
  if (!settings?.aiKey) return base;
  try {
    const prompt = `You sort replies to a cold sales email for ${context.brand || "a small Indian B2B company"}.
Our email subject was: "${String(context.firstSubject || "").slice(0, 150)}".
The reply (newest part only) is between the lines:
-----
Subject: ${String(m.subject || "").slice(0, 200)}
${String(fresh || m.text || "").slice(0, 3000)}
-----
Pick exactly one label: interested (wants details, price, catalogue, a call, samples, partnership), question (asks something but intent unclear), not_now (maybe later), not_interested, unsubscribe (asks to stop or remove), ooo (automatic away message), other.
If the label is interested or question, also write a short, friendly reply (3-5 sentences, plain words, no pricing promises, sign off with just the first name "${String(context.fromName || "").split(/\s+/)[0] || ""}").
Answer as JSON only: {"label":"...","reason":"one short line","suggested_reply":"..."}`;
    const raw = await askClaude({ key: settings.aiKey, model: settings.aiModel || "claude-haiku-5-5", prompt });
    const j = JSON.parse(String(raw).slice(String(raw).indexOf("{"), String(raw).lastIndexOf("}") + 1));
    if (!LABELS.includes(j.label)) return base;
    return { label: j.label, by: "ai", reason: String(j.reason || "").slice(0, 200), suggestedReply: j.suggested_reply ? String(j.suggested_reply).slice(0, 2000) : undefined };
  } catch (e) {
    return { ...base, aiError: String(e.message || e).slice(0, 160) };
  }
}
