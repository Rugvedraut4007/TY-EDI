/*  Blockchain provenance layer
 *
 *  The medicine supply chain is recorded as a chain of blocks. Every block
 *  commits to a set of traceability transactions (rows in `trace_ledger`)
 *  through a Merkle root, links to its parent through `prev_hash`, and carries
 *  a proof-of-work nonce, so any edit to past events invalidates every block
 *  that follows it.
 *
 *      block N-1 ──hash──► block N ──hash──► block N+1
 *                             │
 *                             ├── merkle_root( tx0, tx1, … )
 *                             └── nonce meeting the difficulty target
 *
 *  Nothing here trusts the database: verification recomputes every Merkle root
 *  and every block hash from the stored transactions.
 */
const { sha256, canonical } = require("./hash");

const BLOCK_GENESIS = "MEDSURE-BLOCKCHAIN-GENESIS";
const LEDGER_GENESIS = "MEDSURE-GENESIS";
const DEFAULT_DIFFICULTY = 3;

/**
 * The exact payload a traceability transaction's hash commits to. It lives
 * here (not in lib/ledger.js) so block verification can recompute an event's
 * hash without importing the layer that writes it.
 */
function ledgerPayload(row) {
  return canonical({
    qr_id: row.qr_id || null,
    event: row.event,
    actor_role: row.actor_role || null,
    actor_id: row.actor_id || null,
    details: row.details || null,
    previous_hash: row.previous_hash,
  });
}

/** Number of leading hex zeros a block hash must have. */
function difficulty() {
  const value = Number(process.env.CHAIN_DIFFICULTY ?? DEFAULT_DIFFICULTY);
  return Number.isInteger(value) && value >= 1 && value <= 6 ? value : DEFAULT_DIFFICULTY;
}

/* ------------------------------- Merkle tree ------------------------------ */

/** Root of the Merkle tree over a list of transaction hashes. */
function merkleRoot(hashes) {
  if (!hashes.length) return sha256("medsure:empty-block");
  let level = [...hashes];
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      // An odd node at the end of a level is paired with itself.
      const right = level[i + 1] ?? level[i];
      next.push(sha256(level[i] + right));
    }
    level = next;
  }
  return level[0];
}

/** Authentication path proving one transaction belongs to a block. */
function merkleProof(hashes, index) {
  if (index < 0 || index >= hashes.length) return null;
  const path = [];
  let level = [...hashes];
  let position = index;

  while (level.length > 1) {
    const isLeft = position % 2 === 0;
    const sibling = isLeft ? position + 1 : position - 1;
    path.push({ position: isLeft ? "right" : "left", hash: level[sibling] ?? level[position] });

    const next = [];
    for (let i = 0; i < level.length; i += 2) next.push(sha256(level[i] + (level[i + 1] ?? level[i])));
    level = next;
    position = Math.floor(position / 2);
  }

  return { root: level[0], path };
}

/** Recompute the root from a leaf and its proof path. */
function verifyProof(leaf, path, root) {
  let accumulated = leaf;
  for (const step of path) {
    accumulated = step.position === "right" ? sha256(accumulated + step.hash) : sha256(step.hash + accumulated);
  }
  return accumulated === root;
}

/* ----------------------------- Block hashing ----------------------------- */

/**
 * The exact bytes that get hashed. `sealed_at` is stored as text so the digest
 * can always be recomputed byte-for-byte (a timestamptz round-trip would not be).
 */
function blockHeader({ block_index, prev_hash, merkle_root, nonce, difficulty: target, sealed_at }) {
  return canonical({ block_index, prev_hash, merkle_root, nonce, difficulty: target, sealed_at });
}

function blockHash(header) {
  return sha256(blockHeader(header));
}

/** Increment the nonce until the hash meets the difficulty target. */
function mineBlock({ block_index, prev_hash, merkle_root, sealed_at, difficulty: target }) {
  const prefix = "0".repeat(target);
  // A target of d hex zeros needs ~16^d attempts on average. Allow 4x so a
  // legitimate seal is never rejected by a hard-coded cap at higher difficulty.
  const limit = Math.max(1_000_000, 4 * 16 ** target);
  for (let nonce = 0; nonce < limit; nonce++) {
    const hash = blockHash({ block_index, prev_hash, merkle_root, nonce, difficulty: target, sealed_at });
    if (hash.startsWith(prefix)) return { nonce, hash };
  }
  throw new Error(`No valid nonce found for block ${block_index} at difficulty ${target}`);
}

/* -------------------------------- Storage -------------------------------- */

const DDL = `
CREATE TABLE IF NOT EXISTS chain_blocks (
  id           SERIAL PRIMARY KEY,
  block_index  INTEGER NOT NULL UNIQUE,
  prev_hash    TEXT    NOT NULL,
  merkle_root  TEXT    NOT NULL,
  nonce        INTEGER NOT NULL,
  difficulty   INTEGER NOT NULL,
  hash         TEXT    NOT NULL UNIQUE,
  sealed_at    TEXT    NOT NULL,
  tx_count     INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS chain_block_txs (
  ledger_id INTEGER PRIMARY KEY REFERENCES trace_ledger(id) ON DELETE CASCADE,
  block_id  INTEGER NOT NULL REFERENCES chain_blocks(id) ON DELETE CASCADE,
  position  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chain_txs_block ON chain_block_txs(block_id);
-- Two transactions can never occupy the same slot in one block.
CREATE UNIQUE INDEX IF NOT EXISTS idx_chain_txs_position ON chain_block_txs(block_id, position);
`;

/** Create the chain tables if this database predates them. Safe to call twice. */
async function ensureChainTables(client) {
  await client.query(DDL);
}

/* ------------------------------- Concurrency ------------------------------ */

/* Appending a transaction and sealing a block are global operations: two
 * writers must not link to the same predecessor (that would fork the hash
 * chain) and two miners must not claim the same block index. The in-process
 * queue serialises this server; the advisory lock extends that guarantee to
 * any other process or replica using the same database. */
const CHAIN_LOCK_KEY = 1296384083; // 0x4D454453 = "MEDS"

let sealQueue = Promise.resolve();
function serialized(work) {
  const run = sealQueue.then(work, work);
  sealQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

/**
 * Borrow one connection for a multi-statement operation.
 *
 * Handed a pool, the operation gets a dedicated client so its statements cannot
 * land on different connections, and it owns (and must close) the transaction.
 * Handed a client that is already inside a transaction, it is reused as-is and
 * the caller keeps ownership of the commit/rollback.
 */
async function withConnection(client, work) {
  // A checked-out client (`release()` marks it) is already one connection; only
  // a pool has to lend us one.
  if (typeof client.release === "function") return work(client, { owned: false });
  const connection = await client.connect();
  try {
    return await work(connection, { owned: true });
  } finally {
    connection.release();
  }
}

/**
 * Take the chain lock. When we own the transaction we use a session lock and
 * release it explicitly; inside a caller's transaction we use a transaction
 * lock, which PostgreSQL releases on that transaction's commit or rollback
 * (so the lock is never held past the work it protects).
 */
async function lockChain(connection, owned) {
  if (owned) await connection.query("SELECT pg_advisory_lock($1)", [CHAIN_LOCK_KEY]);
  else await connection.query("SELECT pg_advisory_xact_lock($1)", [CHAIN_LOCK_KEY]);
}

async function unlockChain(connection) {
  await connection.query("SELECT pg_advisory_unlock($1)", [CHAIN_LOCK_KEY]).catch(() => undefined);
}

/**
 * Seal every traceability transaction that is not yet in a block into one new
 * block. Returns the block, or null when there was nothing to seal.
 *
 * The block row and its transaction links are written in one transaction, so a
 * failure part-way through leaves either the whole block or none of it — never
 * a block whose `tx_count` disagrees with the transactions it maps.
 */
async function sealPending(client) {
  return serialized(() =>
    withConnection(client, async (connection, { owned }) => {
      if (owned) await connection.query("BEGIN");
      try {
        await lockChain(connection, owned);
        const block = await sealUnsealed(connection);
        if (owned) await connection.query("COMMIT");
        return block;
      } catch (err) {
        if (owned) await connection.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        if (owned) await unlockChain(connection);
      }
    })
  );
}

/** The actual seal, run while the chain lock is held. */
async function sealUnsealed(client) {
  const { rows: pending } = await client.query(
    `SELECT t.id, t.hash
       FROM trace_ledger t
       LEFT JOIN chain_block_txs m ON m.ledger_id = t.id
      WHERE m.ledger_id IS NULL
      ORDER BY t.id ASC`
  );
  if (!pending.length) return null;

  const { rows: tip } = await client.query(
    "SELECT block_index, hash FROM chain_blocks ORDER BY block_index DESC LIMIT 1"
  );
  const block_index = tip.length ? tip[0].block_index + 1 : 0;
  const prev_hash = tip.length ? tip[0].hash : BLOCK_GENESIS;
  const merkle_root = merkleRoot(pending.map((row) => row.hash));
  const sealed_at = new Date().toISOString();
  const target = difficulty();
  const { nonce, hash } = mineBlock({ block_index, prev_hash, merkle_root, sealed_at, difficulty: target });

  const { rows: inserted } = await client.query(
    `INSERT INTO chain_blocks (block_index, prev_hash, merkle_root, nonce, difficulty, hash, sealed_at, tx_count)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [block_index, prev_hash, merkle_root, nonce, target, hash, sealed_at, pending.length]
  );
  const block = inserted[0];

  for (let position = 0; position < pending.length; position++) {
    await client.query(
      "INSERT INTO chain_block_txs (ledger_id, block_id, position) VALUES ($1,$2,$3)",
      [pending[position].id, block.id, position]
    );
  }

  return block;
}

/** Create tables (if needed) and backfill any transactions from before the chain existed. */
async function ensureChain(client) {
  await ensureChainTables(client);
  const sealed = await sealPending(client);
  return { sealed, ...(await getChainSummary(client)) };
}

/* --------------------------------- Queries -------------------------------- */

async function getChainSummary(client) {
  // Sequential on purpose: `client` is often a connection inside an open
  // transaction, and pipelining queries on one connection is deprecated.
  const { rows: totals } = await client.query(
    "SELECT COUNT(*)::int AS blocks, COALESCE(MAX(block_index), -1) AS height FROM chain_blocks"
  );
  const { rows: unsealed } = await client.query(
    `SELECT COUNT(*)::int AS count
       FROM trace_ledger t LEFT JOIN chain_block_txs m ON m.ledger_id = t.id
      WHERE m.ledger_id IS NULL`
  );
  const { rows: tip } = await client.query(
    "SELECT block_index, hash, sealed_at FROM chain_blocks ORDER BY block_index DESC LIMIT 1"
  );

  return {
    algorithm: "SHA-256 · Merkle root · proof-of-work",
    difficulty: difficulty(),
    blocks: totals[0].blocks,
    height: totals[0].height,
    head: tip.length ? tip[0].hash : BLOCK_GENESIS,
    latestBlockAt: tip.length ? tip[0].sealed_at : null,
    pendingTransactions: unsealed[0].count,
  };
}

async function listBlocks(client, limit = 25, offset = 0) {
  const { rows } = await client.query(
    `SELECT cb.*, COUNT(m.ledger_id)::int AS transaction_count
       FROM chain_blocks cb
       LEFT JOIN chain_block_txs m ON m.block_id = cb.id
      GROUP BY cb.id
      ORDER BY cb.block_index DESC
      LIMIT $1 OFFSET $2`,
    [limit, offset]
  );
  return rows;
}

async function getBlock(client, blockIndex) {
  const { rows } = await client.query("SELECT * FROM chain_blocks WHERE block_index = $1", [blockIndex]);
  if (!rows.length) return null;
  const block = rows[0];

  const { rows: transactions } = await client.query(
    `SELECT t.id, t.qr_id, t.event, t.actor_role, t.actor_name, t.location, t.details,
            t.hash, t.created_at, t.medicine_id, t.shipment_id,
            mi.name AS medicine_name, m.position
       FROM chain_block_txs m
       JOIN trace_ledger t     ON t.id = m.ledger_id
       LEFT JOIN medicines mi  ON mi.id = t.medicine_id
      WHERE m.block_id = $1
      ORDER BY m.position ASC`,
    [block.id]
  );

  return { ...block, transactions };
}

async function getBlockHashes(client, blockId) {
  const { rows } = await client.query(
    `SELECT t.hash
       FROM chain_block_txs m JOIN trace_ledger t ON t.id = m.ledger_id
      WHERE m.block_id = $1
      ORDER BY m.position ASC`,
    [blockId]
  );
  return rows.map((row) => row.hash);
}

/** Transactions for one package QR that are recorded but not sealed yet. */
async function getPendingTrail(client, qrId) {
  const { rows } = await client.query(
    `SELECT t.id, t.qr_id, t.event, t.actor_role, t.actor_name, t.location, t.details,
            t.hash, t.created_at
       FROM trace_ledger t
       LEFT JOIN chain_block_txs m ON m.ledger_id = t.id
      WHERE t.qr_id = $1 AND m.ledger_id IS NULL
      ORDER BY t.id ASC`,
    [qrId]
  );
  return rows;
}

/** Every sealed transaction for one package QR, in order, with its block. */
async function getMedicineTrail(client, qrId) {
  const { rows } = await client.query(
    `SELECT t.id, t.qr_id, t.event, t.actor_role, t.actor_name, t.location, t.details,
            t.hash, t.created_at, m.position,
            cb.block_index, cb.hash AS block_hash, cb.merkle_root, cb.sealed_at, cb.nonce, cb.difficulty
       FROM trace_ledger t
       JOIN chain_block_txs m ON m.ledger_id = t.id
       JOIN chain_blocks cb    ON cb.id = m.block_id
      WHERE t.qr_id = $1
      ORDER BY t.id ASC`,
    [qrId]
  );
  return rows;
}

/** Merkle inclusion proofs for every transaction of one package QR. */
async function getInclusionProofs(client, qrId) {
  const trail = await getMedicineTrail(client, qrId);
  if (!trail.length) return null;

  const byBlock = new Map();
  for (const tx of trail) {
    if (!byBlock.has(tx.block_index)) byBlock.set(tx.block_index, new Set());
    byBlock.get(tx.block_index).add(tx.hash);
  }

  const roots = new Map();
  for (const blockIndex of byBlock.keys()) {
    const { rows } = await client.query("SELECT id, merkle_root FROM chain_blocks WHERE block_index = $1", [blockIndex]);
    if (rows.length) roots.set(blockIndex, { id: rows[0].id, root: rows[0].merkle_root, hashes: await getBlockHashes(client, rows[0].id) });
  }

  const transactions = trail.map((tx) => {
    const info = roots.get(tx.block_index);
    // Trust the stored position (the Merkle tree was built in that order).
    const position = Number.isInteger(tx.position) ? tx.position : info ? info.hashes.indexOf(tx.hash) : -1;
    const proof = info && position >= 0 ? merkleProof(info.hashes, position) : null;

    return {
      transaction: tx.hash,
      event: tx.event,
      actor_role: tx.actor_role,
      actor_name: tx.actor_name,
      created_at: tx.created_at,
      block_index: tx.block_index,
      block_hash: tx.block_hash,
      position,
      merkle_root: tx.merkle_root,
      proof: proof ? proof.path : [],
      verified: Boolean(proof && proof.root === tx.merkle_root && verifyProof(tx.hash, proof.path, tx.merkle_root)),
    };
  });

  return { qr_id: qrId, verified: transactions.every((tx) => tx.verified), transactions };
}

/* ------------------------------ Verification ------------------------------ */

/**
 * Recompute the whole chain from storage.
 * Catches: edited events, edited transaction hashes, re-ordered or missing
 * blocks, a broken link, a Merkle root that no longer matches the transactions,
 * a block hash that no longer matches its header, and missing proof-of-work.
 */
async function verifyBlockchain(client) {
  // Sequential: see getChainSummary — one connection must not be pipelined.
  const { rows: blocks } = await client.query("SELECT * FROM chain_blocks ORDER BY block_index ASC");
  const { rows: links } = await client.query(
    `SELECT m.ledger_id, m.block_id, m.position, t.hash
       FROM chain_block_txs m JOIN trace_ledger t ON t.id = m.ledger_id
      ORDER BY m.block_id ASC, m.position ASC`
  );
  const { rows: ledger } = await client.query("SELECT * FROM trace_ledger ORDER BY id ASC");
  const ledgerById = new Map(ledger.map((row) => [row.id, row]));

  const issues = [];
  const linksByBlock = new Map();
  for (const link of links) {
    if (!linksByBlock.has(link.block_id)) linksByBlock.set(link.block_id, []);
    linksByBlock.get(link.block_id).push(link);
  }

  let previous = BLOCK_GENESIS;
  blocks.forEach((block, position) => {
    if (block.block_index !== position) {
      issues.push({ block: block.block_index, reason: `Block index out of order (expected ${position})` });
    }
    if (block.prev_hash !== previous) {
      issues.push({ block: block.block_index, reason: "prev_hash does not match the previous block" });
    }

    const blockLinks = linksByBlock.get(block.id) || [];
    const hashes = blockLinks.map((link) => link.hash);
    if (hashes.length !== block.tx_count) {
      issues.push({
        block: block.block_index,
        reason: `Stored tx_count ${block.tx_count} does not match ${hashes.length} sealed transactions`,
      });
    }

    // Positions must be 0..n-1 with no gaps or duplicates; a shifted position
    // would change the Merkle tree that was mined.
    blockLinks.forEach((link, position) => {
      if (link.position !== position) {
        issues.push({
          block: block.block_index,
          reason: `Transaction ${link.ledger_id} sits at position ${link.position}, expected ${position}`,
        });
      }
    });

    // Each sealed event must still hash to the value the block committed to.
    // Without this a tampered event would only be caught by the ledger chain
    // check, not by the block that sealed it.
    const edited = blockLinks.filter((link) => {
      const row = ledgerById.get(link.ledger_id);
      return !row || sha256(ledgerPayload(row)) !== row.hash;
    });
    if (edited.length) {
      issues.push({
        block: block.block_index,
        reason: `${edited.length} sealed event(s) were edited after sealing`,
      });
    }

    const root = merkleRoot(hashes);
    if (root !== block.merkle_root) {
      issues.push({ block: block.block_index, reason: "Merkle root does not match the sealed transactions" });
    }

    const recomputed = blockHash({
      block_index: block.block_index,
      prev_hash: block.prev_hash,
      merkle_root: block.merkle_root,
      nonce: block.nonce,
      difficulty: block.difficulty,
      sealed_at: block.sealed_at,
    });
    if (recomputed !== block.hash) {
      issues.push({ block: block.block_index, reason: "Block hash does not match its header" });
    } else if (!block.hash.startsWith("0".repeat(block.difficulty))) {
      issues.push({ block: block.block_index, reason: "Block hash does not meet the difficulty target" });
    }

    previous = block.hash;
  });

  const sealed = new Set(links.map((link) => link.ledger_id));
  const unsealed = ledger.filter((row) => !sealed.has(row.id)).length;
  if (unsealed) {
    issues.push({ block: null, reason: `${unsealed} transaction(s) are not sealed in any block` });
  }

  return {
    valid: issues.length === 0,
    blocks: blocks.length,
    height: blocks.length - 1,
    transactions: ledger.length,
    difficulty: difficulty(),
    checkedAt: new Date().toISOString(),
    issues,
  };
}

module.exports = {
  BLOCK_GENESIS,
  blockHeader,
  blockHash,
  difficulty,
  LEDGER_GENESIS,
  ensureChain,
  ensureChainTables,
  getBlock,
  getChainSummary,
  getInclusionProofs,
  getMedicineTrail,
  getPendingTrail,
  listBlocks,
  lockChain,
  unlockChain,
  withConnection,
  ledgerPayload,
  merkleProof,
  merkleRoot,
  mineBlock,
  sealPending,
  verifyBlockchain,
  verifyProof,
};
