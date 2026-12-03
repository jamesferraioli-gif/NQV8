// api/equity-release.js
// Called when a bounty is cancelled, deadline passes, or work is rejected.
// Calls releaseReservation() on V4 from the Operations wallet,
// returning the reserved units to the founder's available balance.

import { ethers } from 'ethers';
import { verifyCaller, assertCompanyOwner } from './_auth.js';
import { gasOverrides } from './_gas.js';
import { opsAlert } from './_mail.js';
import { getFirestore } from 'firebase-admin/firestore';
import { findEscrow, equityReleaseAllowed } from './_escrow.js';

const EQUITY_REGISTRY_ADDRESS = '0x726a5EEa94C6d3117bbCd05336A0Cfdaf3c9327a';
const ARBITRUM_RPC            = 'https://arb1.arbitrum.io/rpc';

const EQUITY_ABI = [
    "function releaseReservation(bytes32 companyId, bytes32 bountyId) external",
    "function reservations(bytes32 companyId, bytes32 bountyId) external view returns (address founder, address beneficiary, uint128 units, bool active)"
];

function toBytes32(str) {
    return ethers.utils.keccak256(ethers.utils.toUtf8Bytes(str));
}

export default async function handler(req, res) {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const caller = await verifyCaller(req);
    if (!caller) return res.status(401).json({ error: 'Unauthorized' });

    const { companyId, bountyId, reason } = req.body;

    if (!companyId || !bountyId) {
        return res.status(400).json({ error: 'Missing companyId or bountyId' });
    }

    const denied = await assertCompanyOwner(caller, companyId);
    if (denied) return res.status(denied.status).json({ error: denied.error });

    try {
        // ── Is this equity actually due back? ─────────────────────────────
        // Owning the company is not enough. Without this a founder could
        // call the route by hand and take reserved equity back while the
        // builder was still working, or after they had delivered.
        if (typeof bountyId !== 'string' || bountyId.length > 200) return res.status(400).json({ error: 'Missing companyId or bountyId' });
        const snap = await getFirestore().collection('subprojects').doc(bountyId).get();
        const project = snap.exists ? snap.data() : null;
        if (!caller.service) {
            if (!project) return res.status(404).json({ error: 'Bounty not found' });
            if (project.companyId !== companyId) return res.status(403).json({ error: 'That bounty does not belong to this company.' });
            // A bounty with a USDC part: the chain says whether it was refunded.
            let escrowStatus = null;
            const hasCash = project.compensationType === 'cash' || project.compensationType === 'mixed' || project.escrowType === 'mixed';
            if (hasCash) {
                const reader = new ethers.providers.JsonRpcProvider(ARBITRUM_RPC);
                const read = async () => {
                    const { contract, escrowId } = await findEscrow(project, bountyId, reader);
                    return escrowId ? Number((await contract.escrows(escrowId)).status) : null;
                };
                escrowStatus = await read();
                // The page calls this the moment its refund confirms, which
                // can be a beat before this node has caught up.
                if (escrowStatus === 0) { await new Promise(r => setTimeout(r, 2500)); escrowStatus = await read(); }
            }
            const verdict = equityReleaseAllowed(project, { escrowStatus });
            if (!verdict.ok) return res.status(409).json({ error: verdict.why });
        }

        const provider = new ethers.providers.JsonRpcProvider(ARBITRUM_RPC);
        const wallet   = new ethers.Wallet(process.env.OPERATIONS_PRIVATE_KEY, provider);
        const equity   = new ethers.Contract(EQUITY_REGISTRY_ADDRESS, EQUITY_ABI, wallet);

        const companyIdBytes = toBytes32(companyId);
        const bountyIdBytes  = toBytes32(bountyId);

        // Check if reservation is active
        const reservation = await equity.reservations(companyIdBytes, bountyIdBytes);
        if (!reservation.active) {
            return res.status(200).json({
                success: true,
                skipped: true,
                reason: 'No active reservation found — already released or never existed'
            });
        }

        const units = reservation.units.toNumber();
        const tx = await equity.releaseReservation(companyIdBytes, bountyIdBytes, await gasOverrides(provider));
        await tx.wait();

        console.log(`Released ${units} units for bounty ${bountyId}`);
        console.log(`   Reason: ${reason || 'Not specified'}`);
        console.log(`   Tx: ${tx.hash}`);

        return res.status(200).json({
            success: true,
            txHash: tx.hash,
            unitsReleased: units,
            reason
        });

    } catch(e) {
        console.error('equity-release error:', e.message);
        let userMessage = e.message;
        if (e.message.includes('UNPREDICTABLE_GAS_LIMIT') ||
            e.message.includes('gas required exceeds allowance') ||
            e.message.includes('insufficient funds')) {
            userMessage = 'PLATFORM_GAS_ERROR';
            await opsAlert('equity-release', e.message);
        }
        return res.status(500).json({ error: userMessage });
    }
}
