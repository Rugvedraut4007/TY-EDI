/** Generate a short unique human-readable code, e.g. SHP-LK3A-9F2C. */
function genCode(prefix) {
  const stamp = Date.now().toString(36).toUpperCase().slice(-5);
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `${prefix}-${stamp}-${rand}`;
}

/** Build a QR identifier for a medicine batch, e.g. MED-PCM20260901-001. */
async function genQrId(client, batchNo, seq) {
  const padded = String(seq).padStart(3, "0");
  let candidate = `MED-${batchNo}-${padded}`;
  let n = seq;
  // Guarantee uniqueness even for repeated batch numbers.
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const existing = await client.query("SELECT 1 FROM batches WHERE qr_id = $1", [candidate]);
    if (!existing.rows.length) return candidate;
    n += 1;
    candidate = `MED-${batchNo}-${String(n).padStart(3, "0")}`;
  }
}

/** Wrap an async route handler so rejected promises reach the error middleware. */
function asyncH(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

/** Walk parent_qr_id links to build the full lineage (oldest first). */
async function getBatchLineage(client, qrId) {
  const lineage = [];
  let current = qrId;
  while (current) {
    lineage.unshift(current);
    const { rows } = await client.query("SELECT parent_qr_id FROM batches WHERE qr_id = $1", [current]);
    current = rows.length ? rows[0].parent_qr_id : null;
  }
  return lineage;
}

/** Every batch must pass through these three roles to be fully traceable. */
const REQUIRED_STAGES = ["manufacturer", "distributor", "pharmacist"];

/** Turn a set of ledger actor roles into a supply-chain stage summary. */
function stagesFromRoles(roles, { emptied = false, inherited = false } = {}) {
  const stages = {
    manufacturer: roles.has("manufacturer"),
    distributor: roles.has("distributor"),
    pharmacist: roles.has("pharmacist"),
    customer: roles.has("customer"),
    emptied,
    inherited,
  };
  stages.complete = REQUIRED_STAGES.every((stage) => stages[stage]);
  return stages;
}

/** Collect every package created by splitting this batch (all levels down). */
async function getDescendantQrs(client, qrId) {
  const { rows } = await client.query(
    `WITH RECURSIVE tree AS (
       SELECT qr_id FROM batches WHERE parent_qr_id = $1
       UNION ALL
       SELECT b.qr_id FROM batches b JOIN tree t ON b.parent_qr_id = t.qr_id
     )
     SELECT qr_id FROM tree`,
    [qrId]
  );
  return rows.map((r) => r.qr_id);
}

/**
 * Determine which supply-chain stages a batch has passed through.
 *
 * Splitting a package issues a child package that carries the same medicine
 * onwards, so a batch that holds nothing any more (remaining_qty = 0) finishes
 * its journey inside those children. Without looking downstream, a fully
 * dispatched package looks like it never reached a pharmacist and stays
 * flagged forever even though its stock was received. A batch that still holds
 * stock, on the other hand, really does have undelivered medicine in it, so it
 * is only complete once a pharmacist has handled that batch itself.
 */
async function getChainStages(client, qrId) {
  const lineage = await getBatchLineage(client, qrId);
  const { rows } = await client.query(
    `SELECT DISTINCT actor_role FROM trace_ledger WHERE qr_id = ANY($1::text[])`,
    [lineage]
  );
  const roles = new Set(rows.map((r) => r.actor_role));

  const { rows: batchRows } = await client.query(
    "SELECT remaining_qty FROM batches WHERE qr_id = $1",
    [qrId]
  );
  const emptied = batchRows.length > 0 && Number(batchRows[0].remaining_qty) === 0;
  const descendants = emptied ? await getDescendantQrs(client, qrId) : [];

  let inherited = false;
  if (descendants.length) {
    const { rows: childRoles } = await client.query(
      `SELECT DISTINCT actor_role FROM trace_ledger WHERE qr_id = ANY($1::text[])`,
      [descendants]
    );
    for (const row of childRoles) {
      if (!roles.has(row.actor_role)) inherited = true;
      roles.add(row.actor_role);
    }
  }

  return {
    lineage,
    related: [...lineage, ...descendants],
    stages: stagesFromRoles(roles, { emptied, inherited }),
  };
}

module.exports = {
  genCode, genQrId, asyncH, getBatchLineage, getChainStages,
  getDescendantQrs, stagesFromRoles, REQUIRED_STAGES,
};
