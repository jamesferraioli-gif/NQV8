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
import { PURPOSE_PRICE_NQV8 } from './_aikinds.js';

const FEES_RECEIVED_TOPIC = ethers.utils.id('FeesReceived(address,uint256,uint256,uint256)');

export default async function handler(req, res) {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const caller = await verifyCaller(req);
    if (!caller) return res.status(401).json({ error: 'Unauthorized' });
    if (!caller.uid) return res.status(403).json({ error: 'A signed-in user is required' });

    const { txHash, purpose } = req.body || {};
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
        if (!wallet) return res.status(400).json({ error: 'No wallet on file for this account' });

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

        // The payment must be this member's: either their wallet sent it, or
        // the contract recorded their wallet as the payer.
        const sender = receipt.from.toLowerCase();
        const payer  = ('0x' + String(feeLog.topics[1] || '').slice(-40)).toLowerCase();
        if (sender !== wallet && payer !== wallet) {
            const short = a => a.slice(0, 6) + '...' + a.slice(-4);
            return res.status(403).json({ error: `That payment was made from ${short(payer)}, but the wallet saved on this account is ${short(wallet)}` });
        }

        // FeesReceived(address indexed payer, uint256 nqv8Amount, uint256 toOps, uint256 toPool)
        const decoded   = ethers.utils.defaultAbiCoder.decode(['uint256','uint256','uint256'], feeLog.data);
        const paidNQV8  = parseFloat(ethers.utils.formatUnits(decoded[0], NQV8_DECIMALS));

        const requiredNQV8 = PURPOSE_PRICE_NQV8[purpose];

        if (paidNQV8 < requiredNQV8) {
            return res.status(402).json({
                error: `Payment too small for ${purpose}. Paid ${paidNQV8} NQV8, required ${requiredNQV8} NQV8.`
            });
        }

        // ── 5. Burn the hash, then mint the voucher ───────────────────────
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
