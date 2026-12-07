// api/escrow-release.js
// Called when a founder approves submitted work on a USDC bounty.
// Calls releaseEscrow() from the Operations wallet server-side —
// no MetaMask interaction needed for the founder.
// The escrow contract splits automatically: 96.5% to worker, 3.5% to platform.

import { ethers } from 'ethers';
import { verifyCaller } from './_auth.js';
import { gasOverrides } from './_gas.js';
import { initializeApp, getApps, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { forwardEscrowFee } from './_rewards.js';
import { opsAlert } from './_mail.js';
import { findEscrow } from './_escrow.js';
import { settleEngagementBond, bondWalletFor } from './_bonds.js';

function getAdminDb() {
    if (!getApps().length) {
        initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
    }
    return getFirestore();
}

const ARBITRUM_RPC            = 'https://arb1.arbitrum.io/rpc';

/// The job is finished and paid, so the builder's bond goes back to them.
/// Never fails the release it follows: the money has already moved.
async function returnBuilderBond(db, provider, opsWallet, projectId, project) {
    try {
        const bond = await settleEngagementBond({ provider, signer: opsWallet, projectId, bondWallet: bondWalletFor(project), slashBps: 0, reason: 'completed' });
        console.log(`bond outcome for ${projectId}:`, JSON.stringify(bond));
        if (bond.ok) await db.collection('subprojects').doc(projectId).update({ bondOutcome: 'released', bondTxHash: bond.txHash || null, bondSettledAt: new Date() });
    } catch (e) { console.error(`bond return failed for ${projectId}:`, e.message); }
}

export default async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') return res.status(200).end();
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const caller = await verifyCaller(req);
    if (!caller) return res.status(401).json({ error: 'Unauthorized' });

    const { projectId } = req.body;
    if (!projectId) return res.status(400).json({ error: 'Missing projectId' });

    try {
        // ── Who is asking, and for which bounty ───────────────────────────
        // This route pays the builder from the Operations wallet, so being
        // signed in is not enough: the caller must be the person who posted
        // this bounty. Without this check any member could release any open
        // escrow to its builder, including a builder releasing their own.
        if (typeof projectId !== 'string' || projectId.length > 200) return res.status(400).json({ error: 'Missing projectId' });
        const snap = await getAdminDb().collection('subprojects').doc(projectId).get();
        if (!snap.exists) return res.status(404).json({ error: 'Bounty not found' });
        const project = snap.data();
        if (!caller.service) {
            const posterUid = project.ownerUid || project.posterUid;
            if (!caller.uid || (caller.uid !== project.ownerUid && caller.uid !== project.posterUid) || !posterUid) {
                return res.status(403).json({ error: 'Only the person who posted this bounty can release its escrow.' });
            }
        }
        if (project.disputeFiled && !project.disputeResolved) return res.status(409).json({ error: 'A dispute is open on this bounty.' });
        if (project.status !== 'in-progress') return res.status(409).json({ error: 'This bounty is not in progress.' });

        const provider      = new ethers.providers.JsonRpcProvider(ARBITRUM_RPC);
        const opsWallet     = new ethers.Wallet(process.env.OPERATIONS_PRIVATE_KEY, provider);

        // Which contract this bounty's escrow is on, and its id there.
        const { contract: escrowContract, escrowId } = await findEscrow(project, projectId, opsWallet);
        if (!escrowId) {
            return res.status(400).json({ error: 'No escrow found for this project' });
        }

        console.log(`Releasing escrow for project ${projectId}`);

        // Release escrow — contract splits 96.5% to worker, 3.5% to platform
        const tx = await escrowContract.adminRelease(escrowId, await gasOverrides(provider));
        await tx.wait();

        console.log(`Escrow released. Tx: ${tx.hash}`);

        // The 3.5% fee landed in Operations. Move it into the rewards pool,
        // credited to the poster and the worker. The release has happened
        // whatever becomes of this; a failure leaves the fee in Operations.
        await forwardEscrowFee({ db: getAdminDb(), txHash: tx.hash, subprojectId: projectId, requestedBy: caller.uid || 'service' })
            .catch(e => console.error('escrow-release: fee forward failed:', e.message));

        await returnBuilderBond(getAdminDb(), provider, opsWallet, projectId, project);

        return res.status(200).json({
            success: true,
            txHash: tx.hash
        });

    } catch(e) {
        console.error('escrow-release error:', e.message);

        let userMessage = e.message;
        if (e.message.includes('UNPREDICTABLE_GAS_LIMIT') || e.message.includes('gas required exceeds allowance') || e.message.includes('INSUFFICIENT_FUNDS')) {
            // The OPS wallet pays this gas, not the user's. Hand back the
            // sentinel so the frontend shows the platform-issue message and
            // emails ops, instead of telling the founder to fund a wallet
            // they do not control.
            userMessage = 'PLATFORM_GAS_ERROR';
            await opsAlert('escrow-release', e.message);
        } else if (e.message.includes('Not poster')) {
            userMessage = 'Only the posting founder can release escrow.';
        } else if (e.message.includes('Already released') || e.message.includes('Invalid status')) {
            userMessage = 'This escrow has already been released.';
        }

        return res.status(500).json({ error: userMessage });
    }
}
