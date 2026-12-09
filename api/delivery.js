// api/delivery.js
//
// Checklist deliveries: see api/_delivery.js for what and why.
//
//   POST { action: 'check',  projectId, summary, link, lines, files, texts, tree }
//        the builder, before submitting. Claude judges each checklist line.
//        -> { criteria, checks, summary, digest, sig }
//
//   POST { action: 'freeze', projectId, summary, link, lines, files, urls, checks, claudeSummary, sig }
//        the builder, on submitting. Writes the permanent record.
//        -> { deliveryId, criteria }
//
//   POST { action: 'get',    deliveryId }
//        the builder, the poster or an admin. -> { delivery }
//
//   POST { action: 'review', deliveryId, lines: [{ pass, note }], outcome }
//        the poster. Records which lines they marked as met.
//
// The `deliveries` collection has no rule in firestore.rules, so no browser
// can read or write it directly. Everything goes through here.

import { initializeApp, getApps, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { verifyCaller } from './_auth.js';
import { askJSON } from './_plan.js';
import { ADMIN_UIDS } from './_mailbox.js';
import {
    criteriaFor, normalisePayload, digestOf, signChecks, verifyChecks,
    normaliseChecks, checkPrompt, CHECK_SYSTEM
} from './_delivery.js';

export const config = { maxDuration: 120 };

function db() {
    if (!getApps().length) initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
    return getFirestore();
}
const str = (v, max) => (typeof v === 'string' ? v : v == null ? '' : String(v)).trim().slice(0, max);
/// Only files held in the site's own storage are recorded as downloads.
const storedFile = (u) => { const s = str(u, 1200); return s.startsWith('https://firebasestorage.googleapis.com/') ? s : ''; };

export default async function handler(req, res) {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    const caller = await verifyCaller(req);
    if (!caller || !caller.uid) return res.status(401).json({ error: 'Unauthorized' });
    const body = req.body || {}, action = String(body.action || '');

    try {
        const store = db();

        // ── reading a delivery back ─────────────────────────────────────
        if (action === 'get' || action === 'review') {
            const id = str(body.deliveryId, 80);
            if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) return res.status(400).json({ error: 'deliveryId is required' });
            const ref = store.collection('deliveries').doc(id), snap = await ref.get();
            if (!snap.exists) return res.status(404).json({ error: 'Delivery not found' });
            const d = snap.data();
            const isBuilder = d.builderUid === caller.uid, isPoster = d.posterUid === caller.uid, isAdmin = ADMIN_UIDS.includes(caller.uid);

            if (action === 'get') {
                if (!isBuilder && !isPoster && !isAdmin) return res.status(403).json({ error: 'This delivery is not yours to see' });
                return res.status(200).json({ delivery: { id, ...d, createdAt: d.createdAt && d.createdAt.toDate ? d.createdAt.toDate().toISOString() : d.createdAt } });
            }

            if (!isPoster) return res.status(403).json({ error: 'Only the poster can review a delivery' });
            const outcome = ['accepted', 'changes', 'draft'].includes(body.outcome) ? body.outcome : 'draft';
            const lines = d.criteria.map((_, i) => {
                const x = (Array.isArray(body.lines) && body.lines[i]) || {};
                return { pass: x.pass === true ? true : x.pass === false ? false : null, note: str(x.note, 600) };
            });
            const entry = { at: new Date().toISOString(), outcome, lines };
            // The latest marks are kept for display; every decision is kept in the log.
            const log = (Array.isArray(d.reviewLog) ? d.reviewLog : []).concat(outcome === 'draft' ? [] : [entry]).slice(-20);
            await ref.update({ review: entry, reviewLog: log });
            return res.status(200).json({ ok: true, review: entry });
        }

        // ── check and freeze: the builder's side ────────────────────────
        if (action !== 'check' && action !== 'freeze') return res.status(400).json({ error: 'Unknown action' });
        const projectId = str(body.projectId, 80);
        if (!/^[A-Za-z0-9_-]{1,80}$/.test(projectId)) return res.status(400).json({ error: 'projectId is required' });
        const psnap = await store.collection('subprojects').doc(projectId).get();
        if (!psnap.exists) return res.status(404).json({ error: 'Posting not found' });
        const project = psnap.data();
        if (project.acceptedBidderUid !== caller.uid) return res.status(403).json({ error: 'Only the builder on this job can deliver it' });
        if (project.status !== 'in-progress') return res.status(409).json({ error: 'This job is not in progress' });

        const criteria = criteriaFor(project);
        if (!criteria.length) return res.status(200).json({ criteria: [], checks: [], summary: '', none: true });
        const payload = normalisePayload(body, criteria.length);
        const digest = digestOf(projectId, caller.uid, criteria, payload);

        if (action === 'check') {
            const reply = await askJSON({
                system: CHECK_SYSTEM, maxTokens: 4000, effort: 'low', timeoutMs: 90000,
                messages: [{ role: 'user', content: checkPrompt(project, criteria, payload, body.texts, body.tree) }]
            }, { tries: 2 });
            const { checks, summary } = normaliseChecks(reply, criteria.length);
            return res.status(200).json({ criteria, checks, summary, digest, sig: signChecks(digest, checks, summary) });
        }

        // freeze
        const urls = body.urls && typeof body.urls === 'object' ? body.urls : {};
        const files = payload.files.map(f => ({ ...f, url: storedFile(urls[f.sha256]) }));
        let checks = null, claudeSummary = '';
        if (body.sig && Array.isArray(body.checks)) {
            const given = body.checks.slice(0, criteria.length).map(c => ({ verdict: str(c && c.verdict, 20), reason: str(c && c.reason, 400) }));
            const sum = str(body.claudeSummary, 600);
            // Kept only if it is the verdict Claude gave for exactly this content.
            if (given.length === criteria.length && verifyChecks(digest, given, sum, body.sig)) { checks = given; claudeSummary = sum; }
        }
        const prior = await store.collection('deliveries').where('projectId', '==', projectId).get();
        const record = {
            projectId, title: str(project.title, 200),
            builderUid: caller.uid, posterUid: project.posterUid || project.ownerUid || null,
            number: prior.docs.length + 1,
            criteria, lines: payload.lines, summary: payload.summary, link: payload.link, files,
            digest, checks, claudeSummary,
            review: null, reviewLog: [],
            createdAt: new Date()
        };
        const made = await store.collection('deliveries').add(record);
        return res.status(200).json({ deliveryId: made.id, criteria, number: record.number, checked: !!checks });

    } catch (err) {
        console.error('delivery error:', err.message);
        return res.status(500).json({ error: 'The delivery could not be processed just now. Please try again.' });
    }
}
