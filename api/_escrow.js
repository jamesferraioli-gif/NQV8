// api/_escrow.js
//
// One place for which escrow contract a bounty lives on and how its escrow is
// found. Every job and route that touches an escrow goes through here, so the
// two contract versions cannot drift apart between files.
//
// V3 keyed an escrow by the bounty id alone. V4 keys it by bounty id AND
// poster, so the bounty record carries the escrow's id (written by the poster
// when they create it) and this module checks that id against the chain
// before anything acts on it.

import { ethers } from 'ethers';

export const ESCROW_V3_ADDRESS = '0x19E9E191e5F277053Db4373FAbb8fBdEa8A30761';
// ▼ Paste the NQVateEscrowV4 address here after deploying it. While this is
//   all zeros every bounty keeps using V3 and nothing changes.
export const ESCROW_V4_ADDRESS = '0x25e8962f2FD7fd19768352035152cE4e2DbE8e22';

export const ZERO_BYTES32 = '0x' + '0'.repeat(64);

export const ESCROW_ABI = [
    'function adminRelease(bytes32 escrowId) external',
    'function adminRefund(bytes32 escrowId) external',
    'function adminAutoRelease(bytes32 escrowId) external',
    'function resolveDispute(bytes32 escrowId, uint256 workerPct, uint256 posterPct, string claudeRuling) external',
    'function projectToEscrow(bytes32 projectKey) external view returns (bytes32)',
    'function escrowIdOf(string projectId, address poster) external view returns (bytes32)',
    'function escrows(bytes32 escrowId) external view returns (address poster, address worker, uint128 amount, uint64 deadline, uint64 createdAt, uint64 submittedAt, uint64 autoReleaseAt, uint8 status, bool disputeFiled, address disputeFiledBy, uint32 workerPct, uint32 posterPct)'
];

const CREATED_TOPIC = ethers.utils.id('EscrowCreated(bytes32,bytes32,address,address,uint256,uint64)');
const isAddress = a => /^0x[0-9a-fA-F]{40}$/.test(String(a || ''));
export const v4Live = (v4 = ESCROW_V4_ADDRESS) => isAddress(v4) && !/^0x0{40}$/.test(v4);

/// Both contracts' addresses, lower case, for matching logs and transfers.
export function escrowAddresses(v4 = ESCROW_V4_ADDRESS) {
    return [ESCROW_V3_ADDRESS].concat(v4Live(v4) ? [v4] : []).map(a => a.toLowerCase());
}

/// Which contract a bounty's escrow is on. A bounty says so itself
/// (escrowContractAddress, written when the escrow is created); anything that
/// is not exactly the V4 address is treated as V3, which is where every
/// bounty created before V4 lives.
export function escrowVersionFor(project, v4 = ESCROW_V4_ADDRESS) {
    const said = String((project && project.escrowContractAddress) || '').toLowerCase();
    return v4Live(v4) && said === v4.toLowerCase() ? 4 : 3;
}

/// The contract and escrow id for a bounty, or escrowId null when it has none.
///
/// On V4 the id comes from the bounty record, which its poster can edit, so it
/// is only believed if the chain agrees: the escrow must exist, and the
/// contract's own index for (this bounty id, that escrow's poster) must point
/// back at it. An id borrowed from some other bounty fails that test.
export async function findEscrow(project, projectId, signerOrProvider, v4 = ESCROW_V4_ADDRESS) {
    const version  = escrowVersionFor(project, v4);
    const contract = new ethers.Contract(version === 4 ? v4 : ESCROW_V3_ADDRESS, ESCROW_ABI, signerOrProvider);
    if (version === 3) {
        const id = await contract.projectToEscrow(ethers.utils.keccak256(ethers.utils.toUtf8Bytes(projectId)));
        return { contract, version, escrowId: id === ZERO_BYTES32 ? null : id };
    }
    let claimed = String((project && project.escrowId) || '');
    // The id was not saved (the page closed between the transaction and the
    // write): read it off the transaction that created the escrow.
    if (!/^0x[0-9a-fA-F]{64}$/.test(claimed) && /^0x[0-9a-fA-F]{64}$/.test(String((project && project.escrowTxHash) || ''))) {
        try {
            const receipt = await contract.provider.getTransactionReceipt(project.escrowTxHash);
            const log = receipt && receipt.logs.find(l => l.address.toLowerCase() === v4.toLowerCase() && l.topics[0] === CREATED_TOPIC);
            if (log) claimed = log.topics[1];
        } catch (e) { /* treated as no escrow below */ }
    }
    if (!/^0x[0-9a-fA-F]{64}$/.test(claimed) || claimed === ZERO_BYTES32) return { contract, version, escrowId: null };
    const rec = await contract.escrows(claimed);
    if (rec.createdAt.toString() === '0') return { contract, version, escrowId: null };
    const indexed = await contract.escrowIdOf(projectId, rec.poster);
    return { contract, version, escrowId: indexed.toLowerCase() === claimed.toLowerCase() ? claimed : null };
}

// ── When may reserved equity go back to the founder? ─────────────────────
// Used by the release route and by the refund job, so they cannot disagree.

const GRACE_SECS = 3 * 24 * 60 * 60;
const TIMEFRAME_DAYS = { '1day': 1, '3days': 3, '1week': 7, '2weeks': 14, '1month': 30, '2months': 60, '3months': 90 };
const secs = t => !t ? 0 : typeof t.toMillis === 'function' ? Math.floor(t.toMillis() / 1000)
    : t.seconds !== undefined ? Number(t.seconds) : t._seconds !== undefined ? Number(t._seconds)
    : t instanceof Date ? Math.floor(t.getTime() / 1000) : typeof t === 'number' ? Math.floor(t > 1e11 ? t / 1000 : t) : 0;

/// When the work on a bounty is due, in seconds: the extended date if the
/// poster gave more time, else the date set at acceptance, else the accepted
/// timeframe counted from acceptance. Zero if it cannot be told.
export function bountyDueSecs(project) {
    const ext = Number(project && project.extendedDeadlineTs) || 0, set = Number(project && project.deadlineTs) || 0;
    if (ext > 0 || set > 0) return Math.floor(Math.max(ext, set));
    const from = secs(project && (project.acceptedAt || project.deadlineSetAt));
    return from ? from + (TIMEFRAME_DAYS[project.deadline] || 30) * 86400 : 0;
}

const REVISION_SECS = 7 * 24 * 60 * 60;

/// { ok: true, why } when a bounty's reserved equity may go back to the
/// founder, otherwise { ok: false, why } saying what stands in the way.
///
/// escrowStatus is the bounty's USDC escrow as the chain reports it (0 Active,
/// 1 Submitted, 2 Released, 3 Refunded, 4 Disputed, 5 Resolved), or null when
/// the bounty has no USDC escrow. Where there is an escrow the equity follows
/// the cash: it is released only once the chain says the USDC was refunded,
/// which nobody can fake. An equity-only bounty has nothing on-chain to go
/// by, so the due date, any extension and the submissions decide.
export function equityReleaseAllowed(project, { escrowStatus = null, nowSecs = Math.floor(Date.now() / 1000) } = {}) {
    if (!project) return { ok: false, why: 'Bounty not found.' };
    if (project.disputeFiled && !project.disputeResolved) return { ok: false, why: 'A dispute is open on this bounty. The ruling decides what happens to the equity.' };
    if (project.equityTransferred) return { ok: false, why: 'The equity has already been transferred to the builder.' };
    if (escrowStatus !== null) {
        return Number(escrowStatus) === 3 ? { ok: true, why: 'USDC escrow refunded on-chain' }
            : { ok: false, why: 'The equity on this bounty is released when its USDC escrow is refunded, and that has not happened.' };
    }
    const status = String(project.status || '');
    if (status === 'open' && !project.acceptedBidderUid) return { ok: true, why: 'no builder is assigned' };
    if (status !== 'in-progress') return { ok: false, why: 'This bounty is not in progress, so there is no equity to take back this way.' };
    const subs = Array.isArray(project.submissions) ? project.submissions : [];
    if (subs.some(s => s && (s.status === 'pending' || s.status === 'approved' || s.status === 'accepted'))) {
        return { ok: false, why: 'Work has been submitted and is waiting for your answer. Approve it, request changes, or file a dispute.' };
    }
    const due = bountyDueSecs(project);
    if (!due) return { ok: false, why: 'This bounty has no due date on record.' };
    // A change request gives the builder a week to answer it, whatever the due date.
    const lastAsk = subs.reduce((m, s) => Math.max(m, s && s.status === 'changes-requested' ? secs(s.feedbackAt) : 0), 0);
    const opens = Math.max(due, lastAsk ? lastAsk + REVISION_SECS : 0) + GRACE_SECS;
    if (nowSecs < opens) return { ok: false, why: 'The equity can be taken back from ' + new Date(opens * 1000).toISOString().slice(0, 10) + '.', opens };
    return { ok: true, why: 'due date and grace period passed with no work waiting' };
}
