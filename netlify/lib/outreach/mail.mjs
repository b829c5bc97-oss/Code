// Talking to Gmail: sending through SMTP and reading new mail through IMAP, both with the
// inbox's Google app password. Tests swap these out with _setMailImpl.

import { inboxPassword } from "./data.mjs";

let impl = null;
export function _setMailImpl(x) { impl = x; }

async function nodemailer() {
  return (await import("nodemailer")).default;
}

export async function verifyLogin(inbox) {
  if (impl?.verifyLogin) return impl.verifyLogin(inbox);
  const nm = await nodemailer();
  const t = nm.createTransport({ host: inbox.smtpHost, port: inbox.smtpPort, secure: true, auth: { user: inbox.email, pass: inboxPassword(inbox) }, connectionTimeout: 15000, greetingTimeout: 15000 });
  try {
    await t.verify();
  } finally {
    t.close();
  }
  const { ImapFlow } = await import("imapflow");
  const client = imapClient(ImapFlow, inbox);
  await client.connect();
  let uidNext = null;
  try {
    const st = await client.status("INBOX", { uidNext: true, uidValidity: true });
    uidNext = { uidNext: st.uidNext, uidValidity: String(st.uidValidity) };
  } finally {
    await client.logout().catch(() => {});
  }
  return uidNext;
}

// msg: { to, toName, subject, text, html, messageId, inReplyTo, references, headers }
export async function sendMail(inbox, msg) {
  if (impl?.sendMail) return impl.sendMail(inbox, msg);
  const nm = await nodemailer();
  const t = nm.createTransport({ host: inbox.smtpHost, port: inbox.smtpPort, secure: true, auth: { user: inbox.email, pass: inboxPassword(inbox) }, connectionTimeout: 20000, greetingTimeout: 20000, socketTimeout: 30000 });
  try {
    const info = await t.sendMail({
      from: { name: inbox.fromName || inbox.email, address: inbox.email },
      to: msg.toName ? { name: msg.toName, address: msg.to } : msg.to,
      subject: msg.subject,
      text: msg.text,
      html: msg.html,
      messageId: msg.messageId,
      inReplyTo: msg.inReplyTo || undefined,
      references: msg.references?.length ? msg.references : undefined,
      headers: msg.headers || {},
    });
    return { messageId: info.messageId || msg.messageId, accepted: info.accepted, rejected: info.rejected, response: info.response };
  } finally {
    t.close();
  }
}

function imapClient(ImapFlow, inbox) {
  return new ImapFlow({ host: inbox.imapHost, port: inbox.imapPort, secure: true, auth: { user: inbox.email, pass: inboxPassword(inbox) }, logger: false, socketTimeout: 60000, connectionTimeout: 15000, greetingTimeout: 15000 });
}

// New messages in INBOX after lastUid (at most `max`). Returns { messages, lastUid, uidValidity }.
// Each message: { uid, from, fromName, to, subject, date, messageId, inReplyTo, references[], autoSubmitted, failedRecipients[], text }
export async function fetchNew(inbox, { lastUid = 0, uidValidity = null, max = 40 } = {}) {
  if (impl?.fetchNew) return impl.fetchNew(inbox, { lastUid, uidValidity, max });
  const { ImapFlow } = await import("imapflow");
  const client = imapClient(ImapFlow, inbox);
  await client.connect();
  const out = [];
  let newLast = lastUid;
  let validity = uidValidity;
  try {
    const lock = await client.getMailboxLock("INBOX");
    try {
      const mb = client.mailbox;
      validity = String(mb.uidValidity);
      if (uidValidity && validity !== String(uidValidity)) lastUid = Math.max(0, (mb.uidNext || 1) - 50); // mailbox was rebuilt: look at the latest 50
      if (!lastUid) {
        // First look: start from now, don't read old mail.
        return { messages: [], lastUid: Math.max(0, (mb.uidNext || 1) - 1), uidValidity: validity };
      }
      if ((mb.uidNext || 0) <= lastUid + 1) return { messages: [], lastUid, uidValidity: validity };
      // Only the next `max` new messages; the rest wait for the next run.
      const uids = ((await client.search({ uid: `${lastUid + 1}:*` }, { uid: true })) || []).filter((u) => u > lastUid).sort((a, b) => a - b).slice(0, max);
      if (!uids.length) return { messages: [], lastUid, uidValidity: validity };
      const raw = [];
      for await (const m of client.fetch(uids.join(","), { uid: true, source: true, internalDate: true }, { uid: true })) raw.push(m);
      for (const m of raw.sort((a, b) => a.uid - b.uid)) {
        newLast = Math.max(newLast, m.uid);
        out.push(await parseMessage(m.source, m.uid, m.internalDate));
      }
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }
  return { messages: out, lastUid: newLast, uidValidity: validity };
}

// The new part of a reply: cuts the quoted older email ("On ... wrote:", "> ..." lines, Gmail/Outlook separators).
// Turns one raw email into the fields the timer needs.
export async function parseMessage(source, uid = 0, internalDate = null) {
  const { simpleParser } = await import("mailparser");
  try {
    const p = await simpleParser(source, { skipHtmlToText: false, skipImageLinks: true, skipTextToHtml: true });
    const h = p.headers;
    const failed = String(h.get("x-failed-recipients") || "").split(/[,\s]+/).filter((x) => x.includes("@"));
    const refs = [].concat(p.references || []).flatMap((r) => String(r).split(/\s+/)).filter(Boolean);
    return {
      uid,
      from: (p.from?.value?.[0]?.address || "").toLowerCase(),
      fromName: p.from?.value?.[0]?.name || "",
      to: (p.to?.value || []).map((x) => (x.address || "").toLowerCase()),
      subject: p.subject || "",
      date: (p.date || internalDate || new Date()).toISOString(),
      messageId: p.messageId || "",
      inReplyTo: p.inReplyTo || "",
      references: refs,
      autoSubmitted: String(h.get("auto-submitted") || ""),
      precedence: String(h.get("precedence") || ""),
      failedRecipients: failed.map((x) => x.toLowerCase()),
      text: String(p.text || "").slice(0, 20000),
    };
  } catch (e) {
    return { uid, parseError: String(e.message || e) };
  }
}

export function freshPart(text) {
  const lines = String(text || "").replace(/\r/g, "").split("\n");
  const out = [];
  for (const line of lines) {
    if (/^On .+wrote:\s*$/i.test(line.trim()) || /^-{2,}\s*Original Message\s*-{2,}/i.test(line.trim()) || /^From:\s.+/i.test(line.trim()) && out.length > 0 || /^_{5,}/.test(line.trim())) break;
    if (/^>/.test(line)) continue;
    out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
