const express = require("express");
const pool = require("../db");
const { auth, requireRole } = require("../middleware/auth");
const { asyncH } = require("../lib/helpers");
const { verifyChain } = require("../lib/ledger");
const {
  ensureChain,
  getBlock,
  getChainSummary,
  getInclusionProofs,
  getMedicineTrail,
  getPendingTrail,
  listBlocks,
  sealPending,
  verifyBlockchain,
} = require("../lib/blockchain");

const router = express.Router();

/**
 * Read endpoints are public, like /api/verify: anyone holding a package QR must
 * be able to check the provenance proof without an account. Only sealing a new
 * block (a write) requires an admin token.
 */

/** Clamp a query string to a whole number, ignoring junk like `?limit=abc`. */
function intParam(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(Math.trunc(parsed), min), max);
}

// Chain summary: height, difficulty, head hash and recent blocks
router.get(
  "/",
  asyncH(async (req, res) => {
    const limit = intParam(req.query.limit, 25, 1, 100);
    const offset = intParam(req.query.offset, 0, 0, 1_000_000);
    const [summary, blocks] = await Promise.all([getChainSummary(pool), listBlocks(pool, limit, offset)]);
    res.json({ ...summary, blocks });
  })
);

// Full integrity check: Merkle roots, block links, proof-of-work and event hashes
router.get(
  "/verify",
  asyncH(async (req, res) => {
    const [chain, ledgerIntact] = await Promise.all([verifyBlockchain(pool), verifyChain(pool)]);
    res.json({
      ...chain,
      ledgerIntact,
      valid: chain.valid && ledgerIntact,
    });
  })
);

// Track one package QR through the blocks that recorded it
router.get(
  "/medicine/:qrId",
  asyncH(async (req, res) => {
    const { qrId } = req.params;
    const trail = await getMedicineTrail(pool, qrId);
    if (trail.length) {
      return res.json({
        qr_id: qrId,
        sealed: true,
        blocks: [...new Set(trail.map((t) => t.block_index))],
        transactions: trail,
      });
    }

    // Recorded but not sealed yet (for example a database written while the
    // chain was unavailable). Report the events instead of pretending the
    // package is unknown.
    const pending = await getPendingTrail(pool, qrId);
    if (pending.length) {
      return res.json({
        qr_id: qrId,
        sealed: false,
        blocks: [],
        transactions: [],
        pending,
        message: "These events are recorded but not sealed in a block yet",
      });
    }

    return res.status(404).json({ message: "No traceability event or sealed block contains this QR code" });
  })
);

// Merkle inclusion proof for every event of one package
router.get(
  "/proof/:qrId",
  asyncH(async (req, res) => {
    const { qrId } = req.params;
    const proofs = await getInclusionProofs(pool, qrId);
    if (proofs) return res.json({ sealed: true, ...proofs });

    const pending = await getPendingTrail(pool, qrId);
    if (pending.length) {
      return res.status(409).json({
        qr_id: qrId,
        sealed: false,
        pending: pending.length,
        message: "These events are not sealed in a block yet, so no inclusion proof exists",
      });
    }

    return res.status(404).json({ message: "No traceability event or sealed block contains this QR code" });
  })
);

// A single block with the transactions it commits to
router.get(
  "/block/:index",
  asyncH(async (req, res) => {
    const index = Number(req.params.index);
    if (!Number.isInteger(index) || index < 0) {
      return res.status(400).json({ message: "Block index must be a non-negative integer" });
    }
    const block = await getBlock(pool, index);
    if (!block) return res.status(404).json({ message: `Block ${index} does not exist` });
    res.json(block);
  })
);

// Admin: seal any transactions that are waiting for a block
router.post(
  "/seal",
  auth,
  requireRole("admin"),
  asyncH(async (req, res) => {
    await ensureChain(pool);
    const block = await sealPending(pool);
    const summary = await getChainSummary(pool);
    res.status(block ? 201 : 200).json({ sealed: block, created: Boolean(block), summary });
  })
);

module.exports = router;
