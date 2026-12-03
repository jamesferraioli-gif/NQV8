// api/mail-inbound.js
//
// Resend calls this when an email arrives for an @nqvate.com address. The
// message is fetched from Resend and filed in the founder's mailbox.
//
// What is trusted, and why:
//   - The caller must present MAIL_INBOUND_KEY, which is part of the webhook
//     address set in Resend and is known to nobody else.
//   - The call itself only carries an id. The message is then read back from
//     Resend with the site's own API key, so the contents always come from
//     Resend and never from whoever made the call. A forged call can at
//     most name a message that really was received, which is filed once
//     however many times it is named.

import crypto from 'crypto';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { initializeApp, getApps, cert } from 'firebase-admin/app';
import { ADMIN_UIDS, htmlToText, snippetOf, splitFrom } from './_mailbox.js';

if (!getApps().length) initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });

const MAX_TEXT = 200000, MAX_HTML = 500000;
const sameKey = (a, b) => { const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || '')); return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y); };
const list = v => (Array.isArray(v) ? v : []).map(a => String(a).toLowerCase().slice(0, 254)).slice(0, 50);

export default async function handler(req, res) {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    if (!process.env.MAIL_INBOUND_KEY || !process.env.RESEND_API_KEY) return res.status(503).json({ error: 'Inbound mail is not set up' });
    if (!sameKey(req.query && req.query.key, process.env.MAIL_INBOUND_KEY)) return res.status(401).json({ error: 'Unauthorized' });

    const evt = req.body || {};
    if (evt.type !== 'email.received') return res.status(200).json({ ignored: true });
    const emailId = evt.data && evt.data.email_id;
    if (typeof emailId !== 'string' || !/^[0-9a-fA-F-]{16,64}$/.test(emailId)) return res.status(400).json({ error: 'Bad email id' });

    try {
        const db = getFirestore(), ref = db.collection('mailbox').doc('in_' + emailId);
        if ((await ref.get()).exists) return res.status(200).json({ ok: true, already: true });

        const out = await fetch(`https://api.resend.com/emails/receiving/${emailId}`, { headers: { 'Authorization': `Bearer ${process.env.RESEND_API_KEY}` } });
        // Not there (a made-up id) is final. Anything else is worth Resend trying again.
        if (out.status === 404) return res.status(200).json({ ignored: true });
        if (!out.ok) return res.status(502).json({ error: 'Could not read the message from Resend' });
        const m = await out.json();

        const who  = splitFrom(m.headers && m.headers.from, m.from);
        const html = typeof m.html === 'string' ? m.html.slice(0, MAX_HTML) : '';
        const text = (typeof m.text === 'string' && m.text.trim() ? m.text : htmlToText(html)).slice(0, MAX_TEXT);
        await ref.set({
            folder: 'inbox', direction: 'in', read: false,
            from: who.address, fromName: who.name, to: list(m.to), cc: list(m.cc), receivedFor: list(m.received_for),
            subject: String(m.subject || '(no subject)').slice(0, 300), text, html, snippet: snippetOf(text),
            messageId: String(m.message_id || '').slice(0, 500), resendId: emailId,
            auth: m.authentication ? { spf: String(m.authentication.spf || ''), dkim: String(m.authentication.dkim || ''), dmarc: String(m.authentication.dmarc || '') } : null,
            attachments: (Array.isArray(m.attachments) ? m.attachments : []).slice(0, 30).map(a => ({ id: String(a.id || ''), filename: String(a.filename || 'file').slice(0, 200), size: Number(a.size) || 0, contentType: String(a.content_type || '').slice(0, 100), inline: a.content_disposition === 'inline' })),
            at: Date.parse(m.created_at) || Date.now(), storedAt: Date.now()
        });

        // Tell the admins on the site. Nothing is forwarded to another inbox.
        const label = who.name || who.address || 'someone';
        await Promise.all(ADMIN_UIDS.map(uid => db.collection('notifications').add({
            recipientUid: uid, type: 'mailbox', read: false, createdAt: FieldValue.serverTimestamp(),
            message: `New email from ${label}: ${String(m.subject || '(no subject)').slice(0, 120)}`
        }).catch(() => {})));
        return res.status(200).json({ ok: true });
    } catch (e) {
        console.error('mail-inbound error:', e.message);
        return res.status(500).json({ error: 'Could not file the message' });
    }
}
