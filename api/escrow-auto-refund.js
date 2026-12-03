// api/escrow-auto-refund.js
// Runs daily via Vercel cron.
// Finds USDC bounties where:
//   - Status is 'in-progress'
//   - Deadline has passed
//   - No submission has been made (or no accepted submission)
// Auto-refunds the poster's escrow — no manual action needed.

import { ethers } from 'ethers';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { credential } from 'firebase-admin';
import { gasOverrides } from './_gas.js';
import { settleEngagementBond, bondWalletFor } from './_bonds.js';
import { notifyAndMail } from './_mail.js';
import { findEscrow, equityReleaseAllowed } from './_escrow.js';

if (!getApps().length) {
    initializeApp({
        credential: credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT))
    });
}
const db = getFirestore();

const ARBITRUM_RPC            = 'https://arb1.arbitrum.io/rpc';
const EQUITY_REGISTRY_ADDRESS = '0x726a5EEa94C6d3117bbCd05336A0Cfdaf3c9327a';
const EQUITY_ABI = [
    "function releaseReservation(bytes32 companyId, bytes32 bountyId) external",
    "function reservations(bytes32 companyId, bytes32 bountyId) external view returns (address founder, address beneficiary, uint128 units, bool active)"
];

// Deadline string to days mapping
const DEADLINE_DAYS = {
    '1day':    1,
    '3days':   3,
    '1week':   7,
    '2weeks':  14,
    '1month':  30,
    '2months': 60,
    '3months': 90,
    '1 Day':   1,
    '1 Week':  7,
    '1 Month': 30,
    '3 Months':90
};

/// More time the poster agreed to give the builder (index.html, extDecide).
/// The escrow's own deadline cannot be moved, so the later date lives on the
/// bounty and every check here waits for it.
export function extendedDeadline(project) {
    const ts = Number(project && project.extendedDeadlineTs);
    return Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : 0;
}

function deadlineExpired(project) {
    const nowSecs = Math.floor(Date.now() / 1000);
    if (extendedDeadline(project) > nowSecs) return false;
    // The date written when the bid was accepted is exact; the table below is
    // only for older bounties that have none.
    const setTs = Number(project.deadlineTs);
    if (Number.isFinite(setTs) && setTs > 0) return nowSecs > setTs;
    if (!project.acceptedAt) return false;
    const acceptedAt = project.acceptedAt.toDate ? project.acceptedAt.toDate() : new Date(project.acceptedAt);
    const deadlineStr = project.deadline || '1month';
    const days = DEADLINE_DAYS[deadlineStr] || 30;
    const expiryDate = new Date(acceptedAt);
    expiryDate.setDate(expiryDate.getDate() + days);
    return new Date() > expiryDate;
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

    console.log('escrow-auto-refund: checking for expired escrows...');

    try {
        // Find in-progress USDC bounties with no accepted submission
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
                // ── Never refund against delivered work ───────────────────
                // A submission that has not been REJECTED means the builder
                // delivered and the work is either accepted or still sitting
                // unreviewed. Refunding here hands the money back to a poster
                // who simply never clicked accept. Those escrows belong in
                // dispute or auto-release, never in a refund.
                const submissions = project.submissions || [];
                const hasUnrejected = submissions.some(s => s.status !== 'rejected');
                if (hasUnrejected) {
                    console.log(` ${projectId}: ${submissions.length} submission(s) not rejected — will not refund`);
                    continue;
                }

                // Get escrow ID
                // Which contract this bounty's escrow is on, and its id there.
                const { contract: escrowContract, escrowId } = await findEscrow(project, projectId, opsWallet);
                if (!escrowId) {
                    console.log(` ${projectId}: no escrow found, skipping`);
                    continue;
                }

                // Check escrow status — only refund if still active (0=Active)
                const escrow = await escrowContract.escrows(escrowId);
                if (escrow.status !== 0) {
                    console.log(` ${projectId}: escrow status ${escrow.status}, skipping`);
                    continue;
                }

                // ── Honour the contract's own refund window ───────────────
                // claimRefund() requires deadline + AUTO_REFUND_GRACE (3 days).
                // adminRefund() has no timestamp check, so without this the cron
                // refunds three days earlier than the poster could themselves.
                // Read the deadline off the escrow rather than recomputing it
                // from acceptedAt — the chain is the source of truth.
                const AUTO_REFUND_GRACE = 3 * 24 * 60 * 60;
                // An agreed extension counts as the deadline when it is later.
                const refundableAt = Math.max(Number(escrow.deadline), extendedDeadline(project)) + AUTO_REFUND_GRACE;
                if (Math.floor(Date.now() / 1000) < refundableAt) {
                    console.log(` ${projectId}: refundable at ${new Date(refundableAt * 1000).toISOString()}`);
                    continue;
                }

                const amount = ethers.utils.formatUnits(escrow.amount, 6);
                console.log(`Auto-refunding expired escrow for ${projectId}: $${amount} USDC`);

                // Claim refund
                const tx = await escrowContract.adminRefund(escrowId, await gasOverrides(provider));
                await tx.wait();

                console.log(`Refunded ${projectId}. Tx: ${tx.hash}`);

                // ── Equity on a mixed bounty ──────────────────────────────
                // The cash has gone back, so the equity reserved beside it
                // goes back too. Before this, only a refund the poster
                // claimed by hand released it; one made by this job left the
                // equity reserved for good.
                let equityReleaseTx = null;
                if (project.equityReserved && project.companyId && !project.equityTransferred
                    && equityReleaseAllowed(project, { escrowStatus: 3 }).ok) {
                    try {
                        const equity = new ethers.Contract(EQUITY_REGISTRY_ADDRESS, EQUITY_ABI, opsWallet);
                        const cId = ethers.utils.keccak256(ethers.utils.toUtf8Bytes(project.companyId));
                        const bId = ethers.utils.keccak256(ethers.utils.toUtf8Bytes(projectId));
                        if ((await equity.reservations(cId, bId)).active) {
                            const eqTx = await equity.releaseReservation(cId, bId, await gasOverrides(provider));
                            await eqTx.wait();
                            equityReleaseTx = eqTx.hash;
                            console.log(`Released reserved equity for ${projectId}. Tx: ${eqTx.hash}`);
                        }
                    } catch (e) { console.error(`equity release failed for ${projectId}:`, e.message); }
                }

                // ── Engagement bond ───────────────────────────────────────
                // Must run BEFORE the update below, which nulls acceptedBid —
                // that is where the bonded wallet is recorded.
                //
                // Reaching this point means the deadline passed, the grace
                // period passed, nothing was accepted, and no dispute was
                // filed. Graduated even so: a builder who delivered something
                // that was rejected and chose not to contest it is not in the
                // same position as one who never submitted at all.
                const _noSubmissions = (project.submissions || []).length === 0;
                const _bond = await settleEngagementBond({
                    provider,
                    signer:     opsWallet,
                    projectId,
                    bondWallet: bondWalletFor(project),
                    slashBps:   _noSubmissions ? 10000 : 5000,
                    reason:     _noSubmissions
                        ? 'Deadline passed with no submission'
                        : 'Deadline passed with no accepted submission'
                });
                console.log(`bond outcome for ${projectId}:`, JSON.stringify(_bond));

                // Update Firestore
                await db.collection('subprojects').doc(projectId).update({
                    status:              'refunded',
                    refundedAt:          new Date(),
                    refundTxHash:        tx.hash,
                    autoRefunded:        true,
                    autoRefundReason:    'Deadline passed with no accepted submission',
                    ...(equityReleaseTx ? { equityReserved: false, equityReleased: true, equityReleaseTxHash: equityReleaseTx } : {}),
                    bondOutcome:         _bond.action || null,
                    bondSlashBps:        _bond.action === 'slashed' ? _bond.bps : 0,
                    bondBurnedNQV8:      _bond.burned || null,
                    bondTxHash:          _bond.txHash || null,
                    bondNote:            _bond.skipped || _bond.error || null,
                    marketplacePostStatus: 'open',
                    bidsOpen:            true,
                    acceptedBidderUid:   null,
                    acceptedBid:         null
                });

                // Update linked plan node if exists
                if (project.planNodeId) {
                    await db.collection('subprojects').doc(project.planNodeId).update({
                        status: 'refunded',
                        marketplacePostStatus: 'open',
                        marketplacePostId: null
                    }).catch(() => {});
                }

                // Notify poster
                await notifyAndMail(db, {
                    recipientUid: project.ownerUid || project.posterUid,
                    type:         'auto_refund',
                    message:      `Your escrow for "${project.title}" was automatically refunded. The deadline passed with no accepted submission. $${amount} USDC returned to your wallet. Tx: https://arbiscan.io/tx/${tx.hash}`,
                    projectId,
                    read:         false,
                    createdAt:    new Date()
                });

                // Notify builder
                if (project.acceptedBidderUid) {
                    await notifyAndMail(db, {
                        recipientUid: project.acceptedBidderUid,
                        type:         'auto_refund',
                        message:      `The escrow for "${project.title}" was automatically refunded to the poster. The deadline passed with no accepted submission.`
                                      + (_bond.action === 'slashed'
                                          ? ` Your bid bond was slashed ${(_bond.bps / 100).toFixed(0)}% — ${_bond.burned} NQV8 burned, ${_bond.returned} NQV8 returned to your stake.`
                                          : ''),
                        projectId,
                        read:         false,
                        createdAt:    new Date()
                    });
                }

                results.push({ projectId, txHash: tx.hash, amount, status: 'refunded' });

            } catch(e) {
                if (e.message.includes('UNPREDICTABLE_GAS_LIMIT') || 
                    e.message.includes('gas required exceeds allowance') || 
                    e.message.includes('insufficient funds')) {
                    console.error(`PLATFORM GAS LOW — top up Operations wallet. Failed to auto-refund ${projectId}:`, e.message);
                } else {
                    console.error(`Failed to auto-refund ${projectId}:`, e.message);
                }
                results.push({ projectId, status: 'error', error: e.message });
            }
        }

        console.log(`escrow-auto-refund complete. Processed ${results.length} projects.`);
        return res.json({ success: true, processed: results.length, results });

    } catch(e) {
        if (e.message.includes('UNPREDICTABLE_GAS_LIMIT') || 
            e.message.includes('gas required exceeds allowance') || 
            e.message.includes('insufficient funds')) {
            console.error('PLATFORM GAS LOW — top up Operations wallet:', e.message);
        } else {
            console.error('escrow-auto-refund fatal error:', e.message);
        }
        return res.status(500).json({ error: e.message });
    }
}
