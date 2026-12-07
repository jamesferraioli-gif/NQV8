// api/escrow-auto-release.js
// Runs daily via Vercel cron.
// Finds USDC bounties where:
//   - Work was submitted (latest submission status = 'pending')
//   - Poster has not responded in AUTO_RELEASE_DAYS days
// Auto-releases escrow to builder — no manual action needed.

import { ethers } from 'ethers';
import { initializeApp, getApps, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { gasOverrides } from './_gas.js';
import { forwardEscrowFee } from './_rewards.js';
import { notifyAndMail } from './_mail.js';
import { findEscrow } from './_escrow.js';
import { settleEngagementBond, bondWalletFor } from './_bonds.js';

if (!getApps().length) {
    initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
}
const db = getFirestore();

const ARBITRUM_RPC            = 'https://arb1.arbitrum.io/rpc';
const AUTO_RELEASE_DAYS       = parseInt(process.env.AUTO_RELEASE_DAYS || '7');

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
    if (req.method !== 'POST' && req.method !== 'GET') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    const authHeader = req.headers['authorization'];
    if (authHeader !== `Bearer ${process.env.CRON_SECRET}` &&
        authHeader !== `Bearer ${process.env.INTERNAL_API_SECRET}`) {
        return res.status(401).json({ error: 'Unauthorized' });
    }

    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - AUTO_RELEASE_DAYS);

    console.log(`escrow-auto-release: checking for stale USDC submissions before ${cutoff.toISOString()}`);

    try {
        const snap = await db.collection('subprojects')
            .where('status', '==', 'in-progress')
            .where('compensationType', 'in', ['cash', 'mixed'])
            .get();

        const provider       = new ethers.providers.JsonRpcProvider(ARBITRUM_RPC);
        const opsWallet      = new ethers.Wallet(process.env.OPERATIONS_PRIVATE_KEY, provider);

        const results = [];

        for (const doc of snap.docs) {
            const project   = doc.data();
            const projectId = doc.id;

            try {
                // Find latest pending submission
                const submissions = project.submissions || [];
                if (submissions.length === 0) continue;

                const latest = submissions[submissions.length - 1];
                if (latest.status !== 'pending') continue;

                // Check if 7+ days since submission
                const submittedAt = latest.submittedAt?.toDate
                    ? latest.submittedAt.toDate()
                    : new Date(latest.submittedAt);

                if (submittedAt > cutoff) continue;

                // Get escrow ID
                const { contract: escrowContract, escrowId } = await findEscrow(project, projectId, opsWallet);

                if (!escrowId) {
                    console.log(` ${projectId}: no escrow found, skipping`);
                    continue;
                }

                console.log(`Auto-releasing USDC escrow for ${projectId}`);
                const tx = await escrowContract.adminRelease(escrowId, await gasOverrides(provider));
                await tx.wait();

                console.log(`Auto-released ${projectId}. Tx: ${tx.hash}`);

                // The 3.5% fee landed in Operations. Move it into the rewards
                // pool, credited to the poster and the worker — an automatic
                // release earns them the same share as a manual one. A failure
                // here leaves the fee in Operations and changes nothing else.
                await forwardEscrowFee({ db, txHash: tx.hash, subprojectId: projectId, requestedBy: 'auto-release' })
                    .catch(e => console.error(`fee forward failed for ${projectId}:`, e.message));

                // Update Firestore
                await db.collection('subprojects').doc(projectId).update({
                    status:              'completed',
                    completedAt:         new Date(),
                    autoReleased:        true,
                    autoReleasedAt:      new Date(),
                    autoReleaseReason:   `Poster did not respond within ${AUTO_RELEASE_DAYS} days of submission`,
                    escrowReleaseTxHash: tx.hash,
                    marketplacePostStatus: 'completed'
                });

                await returnBuilderBond(db, provider, opsWallet, projectId, project);

                // Notify both parties
                await notifyAndMail(db, {
                    recipientUid: project.acceptedBidderUid,
                    type:         'auto_release',
                    message:      `Escrow auto-released for "${project.title}". The poster did not respond within ${AUTO_RELEASE_DAYS} days. Funds sent to your wallet. Tx: https://arbiscan.io/tx/${tx.hash}`,
                    projectId,
                    read:         false,
                    createdAt:    new Date()
                });

                await notifyAndMail(db, {
                    recipientUid: project.ownerUid || project.posterUid,
                    type:         'auto_release',
                    message:      `Escrow auto-released for "${project.title}". You did not review the submission within ${AUTO_RELEASE_DAYS} days. Funds sent to the builder per NQVate policy.`,
                    projectId,
                    read:         false,
                    createdAt:    new Date()
                });

                results.push({ projectId, txHash: tx.hash, status: 'released' });

            } catch(e) {
                if (e.message.includes('UNPREDICTABLE_GAS_LIMIT') ||
                    e.message.includes('insufficient funds')) {
                    console.error(`PLATFORM GAS LOW — top up Operations wallet. Failed: ${projectId}:`, e.message);
                } else {
                    console.error(`Failed to auto-release ${projectId}:`, e.message);
                }
                results.push({ projectId, status: 'error', error: e.message });
            }
        }

        console.log(`escrow-auto-release complete. Processed ${results.length} projects.`);
        return res.json({ success: true, processed: results.length, results });

    } catch(e) {
        console.error('escrow-auto-release fatal error:', e.message);
        return res.status(500).json({ error: e.message });
    }
}
