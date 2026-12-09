// api/github-webhook.js
//
// GitHub tells us here when something changes on its side. Every message is
// signed with GITHUB_WEBHOOK_SECRET, and anything unsigned is refused.
//
// Handled so far:
//   installation deleted            the founder removed the app: forget it,
//                                   and disconnect the projects that used it
//   installation_repositories       a repository was taken away from the app:
//                                   disconnect the projects that used it

import { initializeApp, getApps, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { verifyWebhook } from './_github.js';

export const config = { maxDuration: 30 };

function db() {
    if (!getApps().length) initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
    return getFirestore();
}

/// The body exactly as it was sent, which is what the signature covers.
async function rawBody(req) {
    if (typeof req.rawBody === 'string' || Buffer.isBuffer(req.rawBody)) return Buffer.from(req.rawBody);
    const chunks = [];
    try { for await (const c of req) chunks.push(typeof c === 'string' ? Buffer.from(c) : c); } catch (e) { /* already read */ }
    return Buffer.concat(chunks);
}

export default async function handler(req, res) {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    const raw = await rawBody(req);
    if (!verifyWebhook(raw, req.headers['x-hub-signature-256'])) return res.status(401).json({ error: 'Bad signature' });
    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch (e) { return res.status(400).json({ error: 'Not JSON' }); }
    const event = String(req.headers['x-github-event'] || '');

    try {
        const store = db();
        const inst = body.installation && body.installation.id != null ? String(body.installation.id) : '';
        if (!/^[0-9]{1,15}$/.test(inst)) return res.status(200).json({ ok: true, ignored: true });

        if (event === 'installation' && body.action === 'deleted') {
            const links = await store.collection('githubLinks').where('installationId', '==', inst).get();
            for (const d of links.docs) await d.ref.delete();
            await store.collection('githubInstalls').doc(inst).delete();
            return res.status(200).json({ ok: true, removed: links.docs.length });
        }
        if (event === 'installation_repositories' && body.action === 'removed') {
            const gone = new Set((body.repositories_removed || []).map(r => r.id));
            const links = await store.collection('githubLinks').where('installationId', '==', inst).get();
            let n = 0;
            for (const d of links.docs) if (gone.has(d.data().repoId)) { await d.ref.delete(); n++; }
            return res.status(200).json({ ok: true, removed: n });
        }
        return res.status(200).json({ ok: true, ignored: true });
    } catch (err) {
        console.error('github-webhook error:', err.message);
        return res.status(500).json({ error: 'Could not process' });
    }
}
