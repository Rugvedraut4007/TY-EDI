const express = require("express");
const pool = require("../db");
const { auth, requireRole } = require("../middleware/auth");
const { asyncH, getChainStages, stagesFromRoles } = require("../lib/helpers");
const { verifyChain } = require("../lib/ledger");

const router = express.Router();
router.use(auth);

// Full trace for a batch QR (admin sees everything, others see a trimmed view)
router.get(
  "/:qrId",
  asyncH(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT b.*, m.name AS medicine_name, m.generic_name, m.strength, m.dosage_form,
              m.official_price, mu.org_name AS manufacturer_org, mu.name AS manufacturer_name
         FROM batches b
         JOIN medicines m ON m.id = b.medicine_id
         JOIN users mu ON mu.id = m.manufacturer_id
        WHERE b.qr_id = $1`,
      [req.params.qrId]
    );
    if (!rows.length) return res.status(404).json({ message: "Unknown QR code" });

    const batch = rows[0];
    const chain = await getChainStages(pool, req.params.qrId);

    const { rows: events } = await pool.query(
      `SELECT id, qr_id, event, actor_role, actor_name, location, details, previous_hash, hash, created_at
         FROM trace_ledger WHERE qr_id = ANY($1::text[]) ORDER BY id ASC`,
      [chain.related]
    );

    const isAdmin = req.user.role === "admin";
    const visible = isAdmin
      ? events
      : events.map((e) => ({
          id: e.id, event: e.event, actor_role: e.actor_role, actor_name: e.actor_name,
          location: e.location, created_at: e.created_at,
        }));

    res.json({ batch, chain: chain.stages, lineage: chain.lineage, related: chain.related, events: visible, full: isAdmin });
  })
);

// Admin: batches whose Manufacturer -> Distributor -> Pharmacist chain is incomplete
router.get(
  "/admin/flags",
  requireRole("admin"),
  asyncH(async (req, res) => {
    const [{ rows: batches }, { rows: ledgerRoles }] = await Promise.all([
      pool.query(
        `SELECT b.id, b.qr_id, b.batch_no, b.quantity, b.remaining_qty, b.state, b.expiry_date,
                b.created_at, b.parent_qr_id, m.id AS medicine_id, m.name AS medicine_name, m.strength,
                mu.org_name AS manufacturer_org, hu.name AS holder_name, hu.role AS holder_role
           FROM batches b
           JOIN medicines m ON m.id = b.medicine_id
           JOIN users mu ON mu.id = m.manufacturer_id
           LEFT JOIN users hu ON hu.id = b.holder_id
          ORDER BY b.created_at DESC`
      ),
      pool.query("SELECT DISTINCT qr_id, actor_role FROM trace_ledger WHERE qr_id IS NOT NULL"),
    ]);

    // One pass over the ledger and the package tree, instead of two queries per batch.
    const rolesByQr = new Map();
    for (const { qr_id, actor_role } of ledgerRoles) {
      if (!rolesByQr.has(qr_id)) rolesByQr.set(qr_id, new Set());
      rolesByQr.get(qr_id).add(actor_role);
    }

    const parentOf = new Map();
    const childrenOf = new Map();
    for (const batch of batches) {
      parentOf.set(batch.qr_id, batch.parent_qr_id || null);
      if (batch.parent_qr_id) {
        if (!childrenOf.has(batch.parent_qr_id)) childrenOf.set(batch.parent_qr_id, []);
        childrenOf.get(batch.parent_qr_id).push(batch.qr_id);
      }
    }

    const collectRoles = (startQrs, next) => {
      const roles = new Set();
      const seen = new Set();
      const queue = [...startQrs];
      while (queue.length) {
        const qr = queue.pop();
        if (!qr || seen.has(qr)) continue;
        seen.add(qr);
        for (const role of rolesByQr.get(qr) || []) roles.add(role);
        queue.push(...next(qr));
      }
      return roles;
    };

    const flags = [];
    for (const batch of batches) {
      // The package's own journey: itself plus every batch it was split from.
      const upstream = [];
      let current = batch.qr_id;
      while (current && !upstream.includes(current)) {
        upstream.push(current);
        current = parentOf.get(current) || null;
      }
      const roles = collectRoles(upstream, () => []);

      // A package with no stock left finished its journey inside the packages
      // that were split out of it, so those count towards the stages as well.
      const emptied = Number(batch.remaining_qty) === 0;
      let inherited = false;
      if (emptied) {
        const downstream = collectRoles(childrenOf.get(batch.qr_id) || [], (qr) => childrenOf.get(qr) || []);
        for (const role of downstream) {
          if (!roles.has(role)) inherited = true;
          roles.add(role);
        }
      }

      const chain = stagesFromRoles(roles, { emptied, inherited });
      if (!chain.complete) flags.push({ ...batch, chain });
    }
    res.json({ flags });
  })
);

// Admin: recent ledger blocks + integrity check
router.get(
  "/admin/ledger",
  requireRole("admin"),
  asyncH(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT t.*, m.name AS medicine_name
         FROM trace_ledger t LEFT JOIN medicines m ON m.id = t.medicine_id
        ORDER BY t.id DESC LIMIT 200`
    );
    const intact = await verifyChain(pool);
    res.json({ ledger: rows, intact, genesis: true });
  })
);

module.exports = router;
