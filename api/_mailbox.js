// api/_mailbox.js
//
// The founder's mailbox: the address it sends from, who may open it, and the
// small text helpers both mailbox routes share.
//
// Mail is kept in the `mailbox` collection. No client rule opens that
// collection, so the only way in or out is these routes, and they answer
// only to the people listed here.

/// Must match ADMIN_UIDS in index.html and api/features.js.
export const ADMIN_UIDS = ['5t0gD2wVnqXXPAQEzfoahx3EIPp2'];

export const MAILBOX_ADDRESS = 'jim@nqvate.com';
export const MAILBOX_FROM    = 'Jim at NQVate <jim@nqvate.com>';

export const FOLDERS = ['inbox', 'drafts', 'sent', 'trash'];
export const MAX_RECIPIENTS = 25;
export const MAX_BODY = 50000, MAX_SUBJECT = 200;

const EMAIL_RE = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]{2,}$/;

/// "a@b.com, Sam <c@d.com>; e@f.com" -> { ok: ['a@b.com', ...], bad: ['...'] }.
/// Lower-cased and de-duplicated, in the order given.
export function parseRecipients(input) {
    const raw = Array.isArray(input) ? input : String(input || '').split(/[,;\n]+/);
    const ok = [], bad = [];
    for (let part of raw) {
        part = String(part || '').trim();
        if (!part) continue;
        const angle = part.match(/<([^<>]+)>\s*$/);
        const addr = (angle ? angle[1] : part).trim().toLowerCase();
        if (EMAIL_RE.test(addr) && addr.length <= 254) { if (!ok.includes(addr)) ok.push(addr); }
        else bad.push(part.slice(0, 80));
    }
    return { ok, bad };
}

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/// What was typed, as a plain HTML email: paragraphs, line breaks and links,
/// nothing else. Everything typed is escaped first.
export function textToHtml(text) {
    const paras = String(text || '').replace(/\r\n/g, '\n').trim().split(/\n{2,}/);
    const body = paras.map(p => {
        const safe = esc(p).replace(/(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g, '<a href="$1" style="color:#1a56db;">$1</a>').replace(/\n/g, '<br>');
        return `<p style="margin:0 0 16px 0;">${safe}</p>`;
    }).join('');
    return `<div style="font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#111827;">${body}</div>`;
}

/// A readable plain-text version of an HTML email, for mail that arrived
/// with no text part. Scripts, styles and tags are dropped.
export function htmlToText(html) {
    return String(html || '')
        .replace(/<(script|style|head|title)[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|li|h[1-6]|table|blockquote)>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
        .replace(/[ \t]{2,}/g, ' ').replace(/[ \t]*\n[ \t]*/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export const snippetOf = text => String(text || '').replace(/\s+/g, ' ').trim().slice(0, 160);

/// "Sam Lee <sam@x.com>" -> { name: 'Sam Lee', address: 'sam@x.com' }.
export function splitFrom(header, fallback) {
    const h = String(header || '').trim();
    const m = h.match(/^\s*"?([^"<]*)"?\s*<([^<>]+)>\s*$/);
    if (m) return { name: m[1].trim().slice(0, 120), address: m[2].trim().toLowerCase().slice(0, 254) };
    return { name: '', address: String(h || fallback || '').trim().toLowerCase().slice(0, 254) };
}
