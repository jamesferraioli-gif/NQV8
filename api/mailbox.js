// api/mailbox.js
//
// The founder's mailbox, for the people in ADMIN_UIDS only. One route, one
// action per request:
//
//   list         { folder }                      -> the messages in a folder, newest first
//   get          { id }                          -> one message in full; marks it read
//   saveDraft    { id?, to, cc, subject, text }  -> keeps a draft
//   send         { draftId?, to, cc, subject, text, separate, replyTo? } -> sends it
//   trash        { id }                          -> moves to Trash; from Trash, deletes for good
//   restore      { id }                          -> out of Trash, back where it was
//   markRead     { id, read }
//   attachments  { id }                          -> fresh download links for a received message
//
// Mail goes out through Resend from jim@nqvate.com, the same service that
// sends the site's own emails. A copy of everything sent is kept here.

import { getFirestore } from 'firebase-admin/firestore';
import { verifyCaller } from './_auth.js';
import { ADMIN_UIDS, MAILBOX_ADDRESS, MAILBOX_FROM, FOLDERS, MAX_RECIPIENTS, MAX_BODY, MAX_SUBJECT, parseRecipients, textToHtml, snippetOf } from './_mailbox.js';

const RESEND = 'https://api.resend.com';
const box = () => getFirestore().collection('mailbox');
const str = (v, max) => String(v == null ? '' : v).slice(0, max);
const idOk = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(id);

async function resend(path, init = {}) {
    const out = await fetch(RESEND + path, { ...init, headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${process.env.RESEND_API_KEY}`, ...(init.headers || {}) } });
    const body = await out.json().catch(() => ({}));
    return { ok: out.ok, status: out.status, body };
}

/// The fields a list shows. The body is left out so a folder loads quickly.
const row = (id, m) => ({
    id, folder: m.folder, direction: m.direction, from: m.from || '', fromName: m.fromName || '', to: m.to || [], cc: m.cc || [],
    subject: m.subject || '', snippet: m.snippet || '', at: m.at || 0, read: m.read !== false, attachments: (m.attachments || []).length
});

export default async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    // A signed-in admin, checked here against their verified token. A server
    // secret is not accepted: no job has any business reading this mailbox.
    const caller = await verifyCaller(req, { allowService: false });
    if (!caller || !caller.uid) return res.status(401).json({ error: 'Unauthorized' });
    if (!ADMIN_UIDS.includes(caller.uid)) return res.status(403).json({ error: 'Admins only' });

    const b = req.body || {}, action = b.action;
    try {
        if (action === 'list') {
            const folder = FOLDERS.includes(b.folder) ? b.folder : 'inbox';
            const [snap, inbox] = await Promise.all([
                box().where('folder', '==', folder).limit(400).get(),
                folder === 'inbox' ? null : box().where('folder', '==', 'inbox').limit(400).get()
            ]);
            const items = snap.docs.map(d => row(d.id, d.data())).sort((x, y) => y.at - x.at).slice(0, 200);
            const unread = (inbox || snap).docs.filter(d => d.data().read === false).length;
            return res.status(200).json({ folder, items, unread, address: MAILBOX_ADDRESS });
        }

        if (action === 'get') {
            if (!idOk(b.id)) return res.status(400).json({ error: 'Missing id' });
            const d = await box().doc(b.id).get();
            if (!d.exists) return res.status(404).json({ error: 'That message is no longer here' });
            const m = d.data();
            if (m.read === false) await d.ref.update({ read: true });
            return res.status(200).json({ message: { ...row(d.id, m), read: true, text: m.text || '', html: m.html || '', auth: m.auth || null, messageId: m.messageId || '', attachmentList: m.attachments || [], failed: m.failed || [], separate: m.separate !== false, prevFolder: m.prevFolder || '', toText: m.toText || '', ccText: m.ccText || '', replyTo: m.replyTo || null } });
        }

        if (action === 'saveDraft') {
            if (b.id && !idOk(b.id)) return res.status(400).json({ error: 'Bad id' });
            const draft = {
                folder: 'drafts', direction: 'out', from: MAILBOX_ADDRESS,
                toText: str(b.to, 2000), ccText: str(b.cc, 2000), to: parseRecipients(b.to).ok, cc: parseRecipients(b.cc).ok,
                subject: str(b.subject, MAX_SUBJECT), text: str(b.text, MAX_BODY), snippet: snippetOf(b.text),
                separate: b.separate !== false, replyTo: b.replyTo && typeof b.replyTo === 'object' ? { id: str(b.replyTo.id, 120), messageId: str(b.replyTo.messageId, 500) } : null,
                at: Date.now(), read: true
            };
            if (b.id) {
                const ref = box().doc(b.id), cur = await ref.get();
                if (!cur.exists || cur.data().folder !== 'drafts') return res.status(404).json({ error: 'That draft is no longer here' });
                await ref.set(draft);
                return res.status(200).json({ id: b.id });
            }
            const ref = await box().add(draft);
            return res.status(200).json({ id: ref.id });
        }

        if (action === 'send') {
            const to = parseRecipients(b.to), cc = parseRecipients(b.cc);
            const subject = str(b.subject, MAX_SUBJECT).trim(), text = str(b.text, MAX_BODY).trim();
            if (to.bad.length || cc.bad.length) return res.status(400).json({ error: 'These do not look like email addresses: ' + to.bad.concat(cc.bad).join(', ') });
            if (!to.ok.length) return res.status(400).json({ error: 'Add at least one person to send to.' });
            if (to.ok.length + cc.ok.length > MAX_RECIPIENTS) return res.status(400).json({ error: `That is more than ${MAX_RECIPIENTS} people. Send it in smaller groups.` });
            if (!subject) return res.status(400).json({ error: 'Add a subject.' });
            if (text.length < 2) return res.status(400).json({ error: 'The message is empty.' });
            if (b.draftId && !idOk(b.draftId)) return res.status(400).json({ error: 'Bad draft id' });
            if (!process.env.RESEND_API_KEY) return res.status(503).json({ error: 'Email is not set up on the server (no RESEND_API_KEY).' });

            const html = textToHtml(text);
            const replyId = b.replyTo && typeof b.replyTo.messageId === 'string' && /^<[^<>\s]{3,400}>$/.test(b.replyTo.messageId) ? b.replyTo.messageId : null;
            const base = { from: MAILBOX_FROM, reply_to: MAILBOX_ADDRESS, subject, html, text, ...(replyId ? { headers: { 'In-Reply-To': replyId, 'References': replyId } } : {}) };
            // A separate copy each: nobody sees who else it went to. Otherwise
            // one email, everyone visible, as a normal group message.
            const separate = b.separate !== false && to.ok.length > 1 && !cc.ok.length;
            const batches = separate ? to.ok.map(a => ({ ...base, to: [a] })) : [{ ...base, to: to.ok, ...(cc.ok.length ? { cc: cc.ok } : {}) }];

            const sentIds = [], failed = [];
            for (const mail of batches) {
                const out = await resend('/emails', { method: 'POST', body: JSON.stringify(mail) });
                if (out.ok && out.body.id) sentIds.push(out.body.id);
                else failed.push({ to: mail.to.join(', '), error: str((out.body && (out.body.message || out.body.error)) || ('HTTP ' + out.status), 300) });
            }
            if (!sentIds.length) return res.status(502).json({ error: 'Nothing was sent. ' + (failed[0] ? failed[0].error : ''), failed });

            const failedTo = failed.map(f => f.to);
            const ref = await box().add({
                folder: 'sent', direction: 'out', from: MAILBOX_ADDRESS, to: to.ok.filter(a => !failedTo.includes(a)), cc: cc.ok,
                subject, text, snippet: snippetOf(text), separate, resendIds: sentIds, failed,
                replyTo: replyId ? { id: str(b.replyTo.id, 120), messageId: replyId } : null, sentByUid: caller.uid, at: Date.now(), read: true
            });
            if (b.draftId) await box().doc(b.draftId).delete().catch(() => {});
            return res.status(200).json({ id: ref.id, sent: sentIds.length, failed });
        }

        if (action === 'trash' || action === 'restore' || action === 'markRead') {
            if (!idOk(b.id)) return res.status(400).json({ error: 'Missing id' });
            const ref = box().doc(b.id), d = await ref.get();
            if (!d.exists) return res.status(404).json({ error: 'That message is no longer here' });
            const m = d.data();
            if (action === 'markRead') { await ref.update({ read: b.read !== false }); return res.status(200).json({ ok: true }); }
            if (action === 'trash') {
                // A draft or anything already in Trash goes for good.
                if (m.folder === 'trash' || m.folder === 'drafts') { await ref.delete(); return res.status(200).json({ ok: true, deleted: true }); }
                await ref.update({ folder: 'trash', prevFolder: m.folder, trashedAt: Date.now() });
                return res.status(200).json({ ok: true, deleted: false });
            }
            if (m.folder !== 'trash') return res.status(409).json({ error: 'That message is not in Trash.' });
            const back = ['inbox', 'sent'].includes(m.prevFolder) ? m.prevFolder : (m.direction === 'in' ? 'inbox' : 'sent');
            await ref.update({ folder: back, prevFolder: null, trashedAt: null });
            return res.status(200).json({ ok: true, folder: back });
        }

        if (action === 'attachments') {
            if (!idOk(b.id)) return res.status(400).json({ error: 'Missing id' });
            const d = await box().doc(b.id).get();
            if (!d.exists || !d.data().resendId) return res.status(404).json({ error: 'That message has no files.' });
            const out = await resend(`/emails/receiving/${encodeURIComponent(d.data().resendId)}/attachments`);
            if (!out.ok) return res.status(502).json({ error: 'The files could not be fetched just now.' });
            return res.status(200).json({ files: (out.body.data || []).map(a => ({ id: a.id, filename: str(a.filename, 200), size: a.size || 0, contentType: str(a.content_type, 100), url: a.download_url, expiresAt: a.expires_at })) });
        }

        return res.status(400).json({ error: 'Unknown action' });
    } catch (e) {
        console.error('mailbox error:', e.message);
        return res.status(500).json({ error: 'The mailbox could not do that just now.' });
    }
}
