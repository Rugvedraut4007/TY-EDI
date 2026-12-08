const { sha256, canonical } = require("./hash");
const {
  LEDGER_GENESIS,
  ledgerPayload,
  sealPending,
  lockChain,
  unlockChain,
  withConnection,
} = require("./blockchain");

const GENESIS = LEDGER_GENESIS;

/** Read the current tip and insert one hash-chained transaction. */
async function insertEntry(client, entry) {
  const last = await client.query(
    "SELECT hash FROM trace_ledger ORDER BY id DESC LIMIT 1"
  );
  const previous_hash = last.rows.length ? last.rows[0].hash : GENESIS;

  const hash = sha256(
    ledgerPayload({
      qr_id: entry.qr_id,
      event: entry.event,
      actor_role: entry.actor_role,
      actor_id: entry.actor_id,
      details: entry.details,
      previous_hash,
    })
  );

  const result = await client.query(
    `INSERT INTO trace_ledger
       (qr_id, batch_id, medicine_id, shipment_id, event, actor_role, actor_id,
        actor_name, location, details, previous_hash, hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     RETURNING *`,
    [
      entry.qr_id || null,
      entry.batch_id || null,
      entry.medicine_id || null,
      entry.shipment_id || null,
      entry.event,
      entry.actor_role || null,
      entry.actor_id || null,
      entry.actor_name || null,
      entry.location || null,
      entry.details ? JSON.stringify(entry.details) : null,
      previous_hash,
      hash,
    ]
  );

  return result.rows[0];
}

/**
 * Append an event to the tamper-evident ledger and seal it into a block.
 *
 * Each row stores the previous row's hash, so altering one event breaks every
 * hash after it; the block layer above (lib/blockchain.js) additionally commits
 * each row into a Merkle root protected by proof-of-work.
 *
 * The chain lock is held across the read of the tip and the insert, so two
 * concurrent writes can never link to the same predecessor and fork the chain.
 * Sealing happens on the same connection, inside the same transaction.
 *
 * Pass `{ seal: false }` when writing many events in one go (the seed script
 * does) and seal them together with `sealPending` afterwards.
 */
async function appendLedger(client, entry, options = {}) {
  return withConnection(client, async (connection, { owned }) => {
    if (owned) await connection.query("BEGIN");
    try {
      await lockChain(connection, owned);
      const row = await insertEntry(connection, entry);
      if (options.seal !== false) await sealPending(connection);
      if (owned) await connection.query("COMMIT");
      return row;
    } catch (err) {
      if (owned) await connection.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      if (owned) await unlockChain(connection);
    }
  });
}

/** Verify that the stored hash chain is intact. Returns true/false. */
async function verifyChain(client) {
  const { rows } = await client.query("SELECT * FROM trace_ledger ORDER BY id ASC");
  let previous = GENESIS;
  for (const row of rows) {
    if (row.previous_hash !== previous) return false;
    if (sha256(ledgerPayload(row)) !== row.hash) return false;
    previous = row.hash;
  }
  return true;
}

module.exports = { sha256, canonical, ledgerPayload, appendLedger, verifyChain, GENESIS, LEDGER_GENESIS };
