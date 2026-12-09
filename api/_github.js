// api/_github.js
//
// Talking to GitHub as the NQVate GitHub App.
//
// The app holds no standing access of its own. A founder installs it on the
// repositories they choose; from then on the site can ask GitHub for a token
// that works on those repositories only and expires within the hour. A
// builder is never given a GitHub login, an invitation or a token: the site
// fetches what they are entitled to, at the moment they are entitled to it.
//
// Environment:
//   GITHUB_APP_ID, GITHUB_APP_SLUG, GITHUB_APP_PRIVATE_KEY,
//   GITHUB_APP_CLIENT_ID, GITHUB_APP_CLIENT_SECRET, GITHUB_WEBHOOK_SECRET

import crypto from 'crypto';

const API = 'https://api.github.com';
const b64u = v => Buffer.from(v).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

export const appSlug = () => String(process.env.GITHUB_APP_SLUG || '').trim().replace(/^.*\//, '');
export function configured() {
    return !!(process.env.GITHUB_APP_ID && process.env.GITHUB_APP_PRIVATE_KEY && process.env.GITHUB_APP_CLIENT_ID
        && process.env.GITHUB_APP_CLIENT_SECRET && appSlug());
}

/// The private key as pasted into Vercel: real line breaks, or "\n" written out.
function privateKey() {
    const k = String(process.env.GITHUB_APP_PRIVATE_KEY || '').trim().replace(/^"|"$/g, '').replace(/\\n/g, '\n');
    if (!/BEGIN [A-Z ]*PRIVATE KEY/.test(k)) throw new Error('GITHUB_APP_PRIVATE_KEY is not a private key');
    return k;
}

/// A short-lived proof that we are the app, signed with its private key.
export function appJwt(now = Math.floor(Date.now() / 1000)) {
    const head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const body = b64u(JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(process.env.GITHUB_APP_ID).trim() }));
    const sig = crypto.createSign('RSA-SHA256').update(head + '.' + body).sign(privateKey());
    return head + '.' + body + '.' + b64u(sig);
}

export class GitHubError extends Error {
    constructor(status, message) { super(message); this.status = status; }
}

/**
 * One call to the GitHub API.
 * @returns the parsed reply, or for `raw` the response itself
 */
export async function gh(path, { token, method = 'GET', body, raw = false, redirect = 'follow' } = {}) {
    const res = await fetch(path.startsWith('http') ? path : API + path, {
        method, redirect,
        headers: {
            'Accept': 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'NQVate',
            ...(token ? { 'Authorization': 'Bearer ' + token } : {}),
            ...(body ? { 'Content-Type': 'application/json' } : {})
        },
        body: body ? JSON.stringify(body) : undefined
    });
    if (raw) return res;
    if (res.status === 204) return null;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new GitHubError(res.status, (data && data.message) || ('GitHub answered ' + res.status));
    return data;
}

/// A token for one installation. Good for up to an hour, and only on the
/// repositories the founder chose when installing.
export async function installationToken(installationId) {
    const r = await gh(`/app/installations/${encodeURIComponent(installationId)}/access_tokens`, { token: appJwt(), method: 'POST' });
    return r.token;
}

/// Swap the one-time code GitHub hands back after an install for a token that
/// acts as the person who installed. Used once, to learn who they are and
/// which installations are theirs, then thrown away.
export async function exchangeCode(code) {
    const res = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { 'Accept': 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'NQVate' },
        body: JSON.stringify({ client_id: process.env.GITHUB_APP_CLIENT_ID, client_secret: process.env.GITHUB_APP_CLIENT_SECRET, code })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) throw new GitHubError(400, data.error_description || 'GitHub did not accept that sign-in. Start the connection again.');
    return data.access_token;
}

/// Every installation of this app the person can manage.
export async function installationsOf(userToken) {
    const out = [];
    for (let page = 1; page <= 3; page++) {
        const r = await gh(`/user/installations?per_page=100&page=${page}`, { token: userToken });
        const rows = (r && r.installations) || [];
        out.push(...rows);
        if (rows.length < 100) break;
    }
    return out;
}

/// GitHub signs every webhook with the shared secret.
export function verifyWebhook(rawBody, signature) {
    const secret = process.env.GITHUB_WEBHOOK_SECRET || '';
    if (secret.length < 16 || !rawBody || !rawBody.length) return false;
    const want = Buffer.from('sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex'));
    const got = Buffer.from(String(signature || ''));
    return want.length === got.length && crypto.timingSafeEqual(want, got);
}

/// "owner/name", and nothing that could bend a URL.
export const repoName = v => { const s = String(v || '').trim(); return /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(s) && !s.includes('..') ? s : ''; };
