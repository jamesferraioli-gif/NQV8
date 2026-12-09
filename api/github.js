// api/github.js
//
// The GitHub connection.
//
// A founder connects one repository to a project. A builder who holds a
// bounty on that project can download the project files from here while the
// bounty is in progress, and at no other time. The builder never gets access
// on GitHub itself, so there is nothing to take away afterwards: every
// download is checked against the state of the bounty at that moment.
//
//   POST { action: 'link', code, installationId }     after installing the app on GitHub
//   POST { action: 'status', companyId }              the project owner
//   POST { action: 'repos', installationId }          someone who linked that installation
//   POST { action: 'connect', companyId, installationId, repo }
//   POST { action: 'disconnect', companyId }
//   POST { action: 'job', projectId }                 the poster or the builder on a job
//   POST { action: 'download', projectId }            the builder, while the job is in progress
//
// githubInstalls, githubLinks and githubAccessLog have no rule in
// firestore.rules, so no browser can read or write them.

import { initializeApp, getApps, cert } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { verifyCaller, assertCompanyOwner } from './_auth.js';
import { gh, installationToken, exchangeCode, installationsOf, appSlug, configured, repoName, GitHubError } from './_github.js';

export const config = { maxDuration: 30 };

function db() {
    if (!getApps().length) initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
    return getFirestore();
}
const id = v => { const s = String(v == null ? '' : v).trim(); return /^[A-Za-z0-9_-]{1,80}$/.test(s) ? s : ''; };
const num = v => { const s = String(v == null ? '' : v).trim(); return /^[0-9]{1,15}$/.test(s) ? s : ''; };

/// The installations this person has proved are theirs.
async function myInstalls(store, uid) {
    const snap = await store.collection('githubInstalls').where('uids', 'array-contains', uid).get();
    return snap.docs.map(d => ({ id: d.id, account: d.data().account || '', kind: d.data().kind || 'User' }));
}

export default async function handler(req, res) {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    const caller = await verifyCaller(req, { allowService: false });
    if (!caller || !caller.uid) return res.status(401).json({ error: 'Unauthorized' });
    if (!configured()) return res.status(503).json({ error: 'The GitHub connection is not set up yet.' });
    const body = req.body || {}, action = String(body.action || '');

    try {
        const store = db();

        // ── after installing the app: prove the installation is theirs ──
        if (action === 'link') {
            const code = String(body.code || '').trim();
            if (!/^[A-Za-z0-9_-]{8,200}$/.test(code)) return res.status(400).json({ error: 'That link from GitHub is not complete. Start the connection again.' });
            const userToken = await exchangeCode(code);
            const [me, installs] = await Promise.all([gh('/user', { token: userToken }), installationsOf(userToken)]);
            // GitHub's own list of what this person can manage is the proof. The
            // installation number in the link is only a hint, and is ignored
            // unless it appears in that list.
            const wanted = num(body.installationId);
            const mine = installs.filter(i => !wanted || String(i.id) === wanted);
            if (!mine.length) {
                return res.status(wanted ? 403 : 200).json(wanted
                    ? { error: 'GitHub does not show that installation as yours.' }
                    : { linked: [], pending: true });
            }
            for (const i of mine) {
                await store.collection('githubInstalls').doc(String(i.id)).set({
                    uids: FieldValue.arrayUnion(caller.uid),
                    account: (i.account && i.account.login) || '', kind: (i.account && i.account.type) || 'User',
                    linkedBy: (me && me.login) || '', linkedAt: new Date()
                }, { merge: true });
            }
            return res.status(200).json({ linked: mine.map(i => ({ id: String(i.id), account: (i.account && i.account.login) || '' })) });
        }

        if (action === 'repos') {
            const inst = num(body.installationId);
            if (!inst) return res.status(400).json({ error: 'installationId is required' });
            if (!(await myInstalls(store, caller.uid)).some(i => i.id === inst)) return res.status(403).json({ error: 'That GitHub installation is not linked to your account.' });
            const token = await installationToken(inst);
            const r = await gh('/installation/repositories?per_page=100', { token });
            return res.status(200).json({ repos: ((r && r.repositories) || []).map(x => ({ name: x.full_name, private: !!x.private, branch: x.default_branch })), more: ((r && r.total_count) || 0) > 100 });
        }

        // ── the project owner ───────────────────────────────────────────
        if (action === 'status' || action === 'connect' || action === 'disconnect') {
            const companyId = id(body.companyId);
            const denied = await assertCompanyOwner(caller, companyId);
            if (denied) return res.status(denied.status).json({ error: denied.error });
            const ref = store.collection('githubLinks').doc(companyId);

            if (action === 'status') {
                const [snap, installs] = await Promise.all([ref.get(), myInstalls(store, caller.uid)]);
                const l = snap.exists ? snap.data() : null;
                return res.status(200).json({ slug: appSlug(), installs, link: l ? { repo: l.repo, branch: l.branch, private: !!l.private } : null });
            }
            if (action === 'disconnect') {
                await ref.delete();
                return res.status(200).json({ ok: true });
            }
            const inst = num(body.installationId), repo = repoName(body.repo);
            if (!inst || !repo) return res.status(400).json({ error: 'Choose a repository.' });
            if (!(await myInstalls(store, caller.uid)).some(i => i.id === inst)) return res.status(403).json({ error: 'That GitHub installation is not linked to your account.' });
            const token = await installationToken(inst);
            let info;
            // Asked with the installation's own token: if the app was not given
            // this repository, GitHub says so here.
            try { info = await gh(`/repos/${repo}`, { token }); }
            catch (e) { return res.status(404).json({ error: 'The NQVate app does not have access to that repository. Add it on GitHub, then try again.' }); }
            await ref.set({
                ownerUid: caller.uid, installationId: inst, repoId: info.id, repo: info.full_name,
                branch: info.default_branch || 'main', private: !!info.private, connectedAt: new Date()
            });
            return res.status(200).json({ ok: true, link: { repo: info.full_name, branch: info.default_branch || 'main', private: !!info.private } });
        }

        // ── on a job ────────────────────────────────────────────────────
        if (action === 'job' || action === 'download') {
            const projectId = id(body.projectId);
            if (!projectId) return res.status(400).json({ error: 'projectId is required' });
            const psnap = await store.collection('subprojects').doc(projectId).get();
            if (!psnap.exists) return res.status(404).json({ error: 'Posting not found' });
            const p = psnap.data();
            const isBuilder = p.acceptedBidderUid === caller.uid, isPoster = p.posterUid === caller.uid || p.ownerUid === caller.uid;
            if (!isBuilder && !isPoster) return res.status(403).json({ error: 'This job is not yours.' });
            const companyId = id(p.companyId || p.projectId);
            const lsnap = companyId ? await store.collection('githubLinks').doc(companyId).get() : null;
            const link = lsnap && lsnap.exists ? lsnap.data() : null;
            const open = p.status === 'in-progress';

            if (action === 'job') {
                return res.status(200).json({
                    connected: !!link, repo: link ? link.repo : null, branch: link ? link.branch : null,
                    role: isBuilder ? 'builder' : 'poster', canDownload: !!link && open && isBuilder
                });
            }

            // download: the builder, and only while they hold the bounty
            if (!link) return res.status(404).json({ error: 'No repository is connected to this project.' });
            if (!isBuilder) return res.status(403).json({ error: 'Only the builder on this job can download the project files here.' });
            if (!open) return res.status(403).json({ error: 'The project files are available only while the bounty is in progress.' });
            let token;
            try { token = await installationToken(link.installationId); }
            catch (e) { return res.status(409).json({ error: 'The founder has removed the NQVate app from their GitHub account, so the files cannot be fetched. Ask them to reconnect it.' }); }
            const ref = encodeURIComponent(link.branch || 'main');
            const [head, zip] = await Promise.all([
                gh(`/repos/${link.repo}/commits/${ref}`, { token }).catch(() => null),
                gh(`/repos/${link.repo}/zipball/${ref}`, { token, raw: true, redirect: 'manual' })
            ]);
            // GitHub answers with a one-time address for the archive that stops
            // working after a few minutes. That address is all the builder gets.
            const url = zip && zip.headers && zip.headers.get('location');
            if (!url || !/^https:\/\/[a-z0-9.-]*github(usercontent)?\.com\//i.test(url)) return res.status(502).json({ error: 'GitHub did not hand over the files. Try again in a moment.' });
            const sha = (head && head.sha) || null;
            await store.collection('githubAccessLog').add({ projectId, companyId, uid: caller.uid, repo: link.repo, branch: link.branch, sha, kind: 'download', at: new Date() });
            return res.status(200).json({ url, sha, name: link.repo.split('/')[1] + (sha ? '-' + sha.slice(0, 7) : '') + '.zip' });
        }

        return res.status(400).json({ error: 'Unknown action' });
    } catch (err) {
        console.error('github error:', err.status || '', err.message);
        if (err instanceof GitHubError && err.status === 400) return res.status(400).json({ error: err.message });
        return res.status(500).json({ error: 'GitHub could not be reached just now. Please try again.' });
    }
}
