// api/claim-voucher.js
// Node runtime. Verifies on-chain that the caller actually paid a platform fee,
// then issues a short-lived single-use voucher the Edge endpoints can check.
//
// Why: verify-docs, verify-metrics and generate-flowmap run on Edge and cannot
// read the chain or Firestore. Without this, any logged-in user could call them
// directly and skip the fee entirely.
//
// Trust model: the on-chain FeesReceived event is the only source of truth.
// The protocolFees Firestore doc is client-written and is NOT trusted here.

import { ethers } from 'ethers';
import { initializeApp, getApps, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { verifyCaller } from './_auth.js';
import { issueVoucher } from './_voucher.js';

if (!getApps().length) {
    initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
}
const db = getFirestore();

const REWARDS_CONTRACT_ADDRESS = '0xAD69239AEC2a0ace4A7E75249CdffD8D0Bf5ad06';   // NQVateRewardsV5
const ARBITRUM_RPC             = 'https://arb1.arbitrum.io/rpc';
const NQV8_DECIMALS            = 18;

// Prices come from the job registry so there is one server-side source of
// truth. Fixed token amounts, not dollar amounts: the fee does not change when
// the token price does, and no tolerance window is needed because there is no
// price drift between the quote and the payment.
// The frontend's NQV8_FEE in index.html mirrors these by hand — a static page
// cannot import from api/.
import { PURPOSE_PRICE_NQV8, PURPOSE_TAG_WEI, PURPOSE_TAG_FROM } from './_aikinds.js';

const FEES_RECEIVED_TOPIC = ethers.utils.id('FeesReceived(address,uint256,uint256,uint256)');

export default async function handler(req, res) {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const caller = await verifyCaller(req);
    if (!caller) return res.status(401).json({ error: 'Unauthorized' });
    if (!caller.uid) return res.status(403).json({ error: 'A signed-in user is required' });

    const { txHash, purpose, signature } = req.body || {};
    if (!txHash || !purpose) return res.status(400).json({ error: 'txHash and purpose are required' });
    if (!PURPOSE_PRICE_NQV8[purpose]) return res.status(400).json({ error: `Unknown purpose: ${purpose}` });
    if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) return res.status(400).json({ error: 'Malformed txHash' });

    try {
        // ── 1. Single use — reserve the hash before doing anything else ───
        const voucherRef = db.collection('vouchers').doc(txHash.toLowerCase());
        const existing   = await voucherRef.get();
        if (existing.exists) {
            return res.status(409).json({
                error: 'This payment has already been used.',
                usedFor: existing.data().purpose,
                usedAt:  existing.data().claimedAt || null
            });
        }

        // ── 2. Which wallet does this user own? ───────────────────────────
        const userDoc = await db.collection('users').doc(caller.uid).get();
        const wallet  = (userDoc.data()?.walletAddress || '').toLowerCase();
        const known   = [wallet].concat(Array.isArray(userDoc.data()?.walletHistory) ? userDoc.data().walletHistory : [])
            .map(w => String(w || '').toLowerCase()).filter(w => /^0x[0-9a-f]{40}$/.test(w));

        // ── 3. The chain is the source of truth ───────────────────────────
        const provider = new ethers.providers.JsonRpcProvider(ARBITRUM_RPC);
        const receipt  = await provider.getTransactionReceipt(txHash);

        if (!receipt)                 return res.status(404).json({ error: 'Transaction not found. It may still be pending.' });
        if (receipt.status !== 1)     return res.status(400).json({ error: 'That transaction failed on-chain' });

        // ── 4. Find the fee inside the transaction ────────────────────────
        // The proof of payment is the FeesReceived event from the rewards
        // contract, not who sent the transaction or what it was sent to. A
        // wallet that has its transactions relayed (a smart account, gas paid
        // by someone else) shows the relayer as the sender and the wallet
        // itself as the target, and the fee is every bit as paid.
        const feeLog = receipt.logs.find(l =>
            l.address.toLowerCase() === REWARDS_CONTRACT_ADDRESS.toLowerCase() &&
            l.topics[0] === FEES_RECEIVED_TOPIC
        );
        if (!feeLog) return res.status(400).json({ error: 'That transaction is not a platform fee payment' });

        // ── 5. Whose payment is it? ───────────────────────────────────────
        // It is this member's if the wallet that sent it, or the wallet the
        // contract recorded as the payer, is one this account has connected.
        // Failing that, the member can prove it by signing a short message
        // with the wallet that paid: only its owner can do that. The page's
        // idea of which wallet is connected can be out of date; a signature
        // cannot be.
        const sender = receipt.from.toLowerCase();
        const payer  = ('0x' + String(feeLog.topics[1] || '').slice(-40)).toLowerCase();
        const signMessage = `NQVate: use payment ${txHash.toLowerCase()} for my account ${caller.uid}`;
        let proven = known.includes(sender) || known.includes(payer);
        if (!proven && typeof signature === 'string' && /^0x[0-9a-fA-F]{130}$/.test(signature)) {
            try {
                const signer = ethers.utils.verifyMessage(signMessage, signature).toLowerCase();
                proven = signer === sender || signer === payer;
            } catch (e) { /* not a signature we can read */ }
        }
        if (!proven) {
            const short = a => a.slice(0, 6) + '...' + a.slice(-4);
            return res.status(403).json({
                error: `That payment was made from ${short(sender)}, but the wallet saved on this account is ${wallet ? short(wallet) : 'not set'}`,
                needsSignature: true, signMessage, paidFrom: sender
            });
        }

        // ── 6. Is it the fee for this job? ────────────────────────────────
        // FeesReceived(address indexed payer, uint256 nqv8Amount, uint256 toOps, uint256 toPool)
        const decoded   = ethers.utils.defaultAbiCoder.decode(['uint256','uint256','uint256'], feeLog.data);
        const paidRaw   = decoded[0];
        const paidNQV8  = parseFloat(ethers.utils.formatUnits(paidRaw, NQV8_DECIMALS));

        const requiredNQV8 = PURPOSE_PRICE_NQV8[purpose];
        const priceRaw     = ethers.utils.parseUnits(String(requiredNQV8), NQV8_DECIMALS);
        const exactRaw     = priceRaw.add(PURPOSE_TAG_WEI[purpose] || 0);

        if (paidRaw.lt(priceRaw)) {
            return res.status(402).json({
                error: `Payment too small for ${purpose}. Paid ${paidNQV8} NQV8, required ${requiredNQV8} NQV8.`
            });
        }
        // The amount carries a mark saying which job it pays for (see
        // PURPOSE_TAG_WEI). A fee paid for something else, a dispute or a
        // posting, has no mark, or another job's, and is refused here.
        // Payments from before the marks existed are let through on amount.
        if (!paidRaw.eq(exactRaw)) {
            const block = await provider.getBlock(receipt.blockNumber);
            if (!block || block.timestamp >= PURPOSE_TAG_FROM) {
                return res.status(402).json({ error: 'That payment was a fee for something else, so it cannot be used for this.' });
            }
        }

        // ── 7. Burn the hash, then mint the voucher ───────────────────────
        try {
            await voucherRef.create({
                txHash:     txHash.toLowerCase(),
                uid:        caller.uid,
                wallet,
                purpose,
                paidNQV8,
                requiredNQV8,
                claimedAt:  new Date()
            });
        } catch (raceErr) {
            // create() fails if the doc appeared between our read and write
            return res.status(409).json({ error: 'This payment has already been used.' });
        }

        const voucher = await issueVoucher({ uid: caller.uid, purpose, txHash });

        console.log(`Voucher issued: ${purpose} for ${caller.uid} (${paidNQV8} NQV8)`);
        return res.status(200).json({ success: true, voucher });

    } catch (e) {
        console.error('claim-voucher error:', e.message);
        return res.status(500).json({ error: e.message });
    }
}
