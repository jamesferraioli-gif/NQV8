// api/lock-bid-bond.js
//
// Locks a builder's bid bond on NQVateStakingV2.
//
// lockBond is onlyOwner, so this has to run server-side with the ops key —
// the browser cannot call it. That makes this endpoint the thing standing
// between a bidder and somebody else's staked NQV8, hence the checks below.
//
// WHY A SIGNATURE: a Firebase token proves who the USER is, not which wallet
// they control, and the user document does not record one. Without proof of
// control, any signed-in user could pass a stranger's address and lock that
// stranger's stake behind a bid they never placed — a griefing attack that
// costs the attacker nothing. So the bidder signs a message naming the
// project and their wallet, and the address is recovered from it rather than
// taken on trust.
//
// WHY THE AMOUNT IS NOT A PARAMETER: it is read from the project document,
// where it was frozen at posting time. A client-supplied amount would let a
// bidder post a 1 NQV8 bond on a $50,000 bounty.

export const config = { maxDuration: 60 };

import { ethers } from 'ethers';
import { initializeApp, getApps, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { verifyCaller } from './_auth.js';
import { gasOverrides } from './_gas.js';

const STAKING_ADDRESS = '0x5d430f7Faae867E0A8a02EcCcbE21eF40628937c';
const ARBITRUM_RPC    = 'https://arb1.arbitrum.io/rpc';

/// How long a signed request stays valid. Long enough to cover a slow stake
/// transaction in the same flow, short enough that a leaked signature is not
/// a standing authorisation.
const SIG_MAX_AGE_MS = 15 * 60 * 1000;

/// Grace beyond the bounty's own target before an undecided bid auto-frees.
const BID_EXPIRY_GRACE_DAYS = 14;

const BOND_KIND_BID = 1;

// The published limits on a bid bond. The page computes a posting's bond and
// the database rules hold it inside this band and freeze it, but this endpoint
// is what moves a builder's stake, so it checks for itself. Keep in step with
// BOND_MIN_NQV8 / BOND_MAX_NQV8 in index.html and with firestore.rules.
const BOND_MIN_NQV8 = 100;
const BOND_MAX_NQV8 = 500000;

/// keccak256("stake(uint256)")[0:4]
const STAKE_SELECTOR = '0xa694fc3a';

/// How recent a stake transaction must be to count as "staked for this bid".
/// Without this, a wallet could point at a stake from months ago — reward
/// stake — and claim the whole of it as cooldown-exempt.
const STAKE_MAX_AGE_MS = 30 * 60 * 1000;

/// Where a stake leaves a trace the server can find for itself: the token
/// moving from the bidder to the staking contract.
const NQV8_TOKEN     = '0x02b3EF81d6577507114BB26F91F1a8d0A7bB1B67';
const TRANSFER_TOPIC = ethers.utils.id('Transfer(address,address,uint256)');
/// Arbitrum makes about four blocks a second, so this is a little over the
/// 30 minutes a stake may be old. The age itself is still checked by time.
const STAKE_LOOKBACK_BLOCKS = 10000;

const STAKING_ABI = [
    "function lockBond(bytes32 bondId, address holder, uint256 amount, bytes32 ref, uint8 kind, uint64 expiresAt, uint256 creditOnRelease) external",
    "function getBond(bytes32 bondId) external view returns (tuple(address holder, uint256 amount, bytes32 ref, uint8 kind, uint8 status, uint64 createdAt, uint64 expiresAt, uint256 creditOnRelease))",
    "function availableToUnstake(address user) external view returns (uint256)",
    "function paused() external view returns (bool)"
];

const TIMEFRAME_DAYS = {
    '1day': 1, '3days': 3, '1week': 7, '2weeks': 14,
    '1month': 30, '2months': 60, '3months': 90
};

function getAdminDb() {
    if (!getApps().length) {
        initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
    }
    return getFirestore();
}

/// Must match bidBondId() in index.html — a mismatch would lock a bond the
/// frontend can never find again.
function bidBondId(projectId, holder) {
    return ethers.utils.solidityKeccak256(
        ['string', 'address', 'uint8'],
        [projectId, holder, BOND_KIND_BID]
    );
}

/// Must match bidBondMessage() in index.html, byte for byte, or recovery
/// yields a different address and every bid fails.
function bidBondMessage(projectId, holder, issuedAt) {
    return [
        'NQVate bid bond authorisation',
        `Project: ${projectId}`,
        `Wallet: ${holder.toLowerCase()}`,
        `Issued: ${issuedAt}`,
        '',
        'Signing this does not move funds. It proves you control this wallet',
        'so NQVate can lock your bid bond against it.'
    ].join('\n');
}

/**
 * How much the bidder actually staked for this bid, or zero.
 *
 * Four things have to hold, and each one closes a different way of claiming
 * credit that was not earned:
 *   - the transaction is a real stake() to this contract, sent BY the holder
 *   - it succeeded
 *   - it is recent, so an old reward stake cannot be re-labelled
 *   - it has not been used to claim credit on another bid
 *
 * Anything that does not hold returns zero rather than throwing. The bid
 * still goes through; the bidder simply serves the ordinary cooldown, which
 * is the safe direction to fail in.
 */
async function verifiedStakeAmount(db, provider, stakeTxHash, holder, bondAmountWei) {
    try {
        if (!/^0x[0-9a-fA-F]{64}$/.test(stakeTxHash)) return ethers.constants.Zero;

        const [tx, receipt] = await Promise.all([
            provider.getTransaction(stakeTxHash),
            provider.getTransactionReceipt(stakeTxHash)
        ]);
        if (!tx || !receipt || receipt.status !== 1)                           return ethers.constants.Zero;
        if (!tx.to || tx.to.toLowerCase() !== STAKING_ADDRESS.toLowerCase())   return ethers.constants.Zero;
        if (tx.from.toLowerCase() !== String(holder).toLowerCase())            return ethers.constants.Zero;
        if (!tx.data || !tx.data.toLowerCase().startsWith(STAKE_SELECTOR))     return ethers.constants.Zero;

        const block = await provider.getBlock(receipt.blockNumber);
        if (!block || (Date.now() - block.timestamp * 1000) > STAKE_MAX_AGE_MS) return ethers.constants.Zero;

        const [staked] = ethers.utils.defaultAbiCoder.decode(['uint256'], '0x' + tx.data.slice(10));

        // Claim it exactly once. create() fails if the document exists, which
        // makes this atomic without a transaction.
        try {
            await db.collection('usedStakeTxs').doc(stakeTxHash.toLowerCase()).create({
                holder: String(holder).toLowerCase(),
                amount: staked.toString(),
                usedAt: new Date()
            });
        } catch (e) {
            return ethers.constants.Zero;   // already claimed
        }

        return staked.gt(bondAmountWei) ? bondAmountWei : staked;
    } catch (e) {
        console.warn('stake verification failed:', e.message);
        return ethers.constants.Zero;
    }
}

/**
 * The bidder's own recent stakes, newest first, found on Arbitrum.
 *
 * The page is supposed to hand over the stake's transaction hash, but on a
 * phone the wallet's answer often never reaches the page, and then a builder
 * who staked for this bid was left serving the 30-day cooldown for nothing.
 * The chain knows what they staked whether or not the page does.
 *
 * Returns hashes only. Each one still has to pass verifiedStakeAmount, so
 * this widens where the proof is looked for, not what counts as proof.
 */
async function recentStakeTxs(provider, holder) {
    try {
        const latest = await provider.getBlockNumber();
        const logs = await provider.getLogs({
            address:   NQV8_TOKEN,
            fromBlock: Math.max(0, latest - STAKE_LOOKBACK_BLOCKS),
            toBlock:   latest,
            topics:    [TRANSFER_TOPIC, ethers.utils.hexZeroPad(holder, 32), ethers.utils.hexZeroPad(STAKING_ADDRESS, 32)]
        });
        return [...new Set(logs.map(l => String(l.transactionHash).toLowerCase()).reverse())].slice(0, 6);
    } catch (e) {
        console.warn('could not look for recent stakes:', e.message);
        return [];
    }
}

export default async function handler(req, res) {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const caller = await verifyCaller(req);
    if (!caller) return res.status(401).json({ error: 'Unauthorized' });

    const { projectId, holder, issuedAt, signature, stakeTxHash } = req.body || {};
    if (!projectId || !holder || !issuedAt || !signature) {
        return res.status(400).json({ error: 'Missing projectId, holder, issuedAt or signature' });
    }
    if (!ethers.utils.isAddress(holder)) {
        return res.status(400).json({ error: 'Invalid wallet address' });
    }

    // ── 1. The signature must be fresh ────────────────────────────────────
    const issuedMs = Date.parse(issuedAt);
    if (!Number.isFinite(issuedMs)) {
        return res.status(400).json({ error: 'Invalid issuedAt' });
    }
    const age = Date.now() - issuedMs;
    if (age > SIG_MAX_AGE_MS || age < -60_000) {
        return res.status(400).json({ error: 'Authorisation expired — please place the bid again' });
    }

    // ── 2. …and must actually come from the wallet being bonded ───────────
    let recovered;
    try {
        recovered = ethers.utils.verifyMessage(bidBondMessage(projectId, holder, issuedAt), signature);
    } catch (e) {
        return res.status(400).json({ error: 'Signature could not be read' });
    }
    if (recovered.toLowerCase() !== String(holder).toLowerCase()) {
        return res.status(403).json({ error: 'Signature does not match the wallet' });
    }

    try {
        const db   = getAdminDb();
        const snap = await db.collection('subprojects').doc(projectId).get();
        if (!snap.exists) return res.status(404).json({ error: 'Posting not found' });
        const project = snap.data();

        // ── 3. The posting must still be open to bids ─────────────────────
        if (project.bidsOpen === false || project.status === 'in-progress') {
            return res.status(409).json({ error: 'This posting is no longer accepting bids' });
        }
        if (project.posterUid === caller.uid || project.ownerUid === caller.uid) {
            return res.status(403).json({ error: 'You cannot bid on your own posting' });
        }

        // ── 4. The amount comes from the posting, never the caller ────────
        const bondNQV8 = Number(project.bondNQV8);
        if (!Number.isFinite(bondNQV8) || bondNQV8 <= 0) {
            return res.status(409).json({
                error: 'This posting has no bond requirement recorded, so a bid bond cannot be locked'
            });
        }
        if (bondNQV8 < BOND_MIN_NQV8 || bondNQV8 > BOND_MAX_NQV8) {
            console.warn(`lock-bid-bond: posting ${projectId} carries a bond of ${bondNQV8} NQV8, outside ${BOND_MIN_NQV8}-${BOND_MAX_NQV8}`);
            return res.status(409).json({
                error: `This posting's bond (${bondNQV8.toLocaleString('en-US')} NQV8) is outside the allowed range of ` +
                       `${BOND_MIN_NQV8.toLocaleString('en-US')} to ${BOND_MAX_NQV8.toLocaleString('en-US')} NQV8, so a bid cannot be placed on it`
            });
        }
        const amountWei = ethers.utils.parseUnits(String(bondNQV8), 18);

        const provider = new ethers.providers.JsonRpcProvider(ARBITRUM_RPC);
        const wallet   = new ethers.Wallet(process.env.OPERATIONS_PRIVATE_KEY, provider);
        const staking  = new ethers.Contract(STAKING_ADDRESS, STAKING_ABI, wallet);

        const bondId = bidBondId(projectId, holder);

        // ── 5. Idempotent: a retry must not revert or double-lock ─────────
        const existing = await staking.getBond(bondId);
        if (existing.status === 1) {
            return res.status(200).json({
                success: true, alreadyLocked: true, bondId,
                amount: ethers.utils.formatUnits(existing.amount, 18)
            });
        }
        if (existing.status === 2 || existing.status === 3) {
            return res.status(409).json({
                error: 'A bond for this posting and wallet has already been settled'
            });
        }

        if (await staking.paused()) {
            return res.status(503).json({ error: 'Staking is paused — bids are temporarily unavailable' });
        }

        // ── 6. Pre-flight the revert so the bidder gets a usable message ──
        const free = await staking.availableToUnstake(holder);
        if (free.lt(amountWei)) {
            return res.status(409).json({
                error: 'Not enough free staked NQV8 to cover the bond',
                required:  ethers.utils.formatUnits(amountWei, 18),
                available: ethers.utils.formatUnits(free, 18)
            });
        }

        // ── 7. How much of this bond may skip the 30-day cooldown ────────
        // Only NQV8 the bidder staked FOR this bid. Verified against the
        // actual stake transaction rather than taken from the request: this
        // number decides how much stake escapes the cooldown, so a client
        // that could set it freely could set it to everything.
        let creditOnRelease = ethers.constants.Zero;
        if (stakeTxHash) {
            creditOnRelease = await verifiedStakeAmount(db, provider, stakeTxHash, holder, amountWei);
        }
        // The page did not say, or what it said did not cover the bond: look
        // on the chain for what this wallet staked in the last half hour.
        // A top-up made in two transactions counts as the sum of both.
        if (creditOnRelease.lt(amountWei)) {
            const tried = String(stakeTxHash || '').toLowerCase();
            for (const hash of await recentStakeTxs(provider, holder)) {
                if (hash === tried) continue;
                creditOnRelease = creditOnRelease.add(
                    await verifiedStakeAmount(db, provider, hash, holder, amountWei.sub(creditOnRelease)));
                if (creditOnRelease.gte(amountWei)) break;
            }
        }

        // ── 8. Expiry, so an undecided founder cannot strand the capital ──
        const days      = TIMEFRAME_DAYS[project.targetTimeframe] || 7;
        const expiresAt = Math.floor(Date.now() / 1000) + (days + BID_EXPIRY_GRACE_DAYS) * 86400;

        const tx = await staking.lockBond(
            bondId,
            holder,
            amountWei,
            ethers.utils.id(projectId),
            BOND_KIND_BID,
            expiresAt,
            creditOnRelease,
            await gasOverrides(provider)
        );
        const receipt = await tx.wait();
        if (!receipt || receipt.status === 0) throw new Error('lockBond reverted');

        return res.status(200).json({
            success:   true,
            bondId,
            amount:    String(bondNQV8),
            expiresAt,
            creditOnRelease: ethers.utils.formatUnits(creditOnRelease, 18),
            txHash:    tx.hash
        });

    } catch (e) {
        console.error('lock-bid-bond failed:', e);
        return res.status(500).json({ error: e.message });
    }
}
