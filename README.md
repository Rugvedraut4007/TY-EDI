# MedSure — application

This folder contains the MedSure application:

- **`src/`** — React frontend (Tailwind CSS)
- **`server/`** — Node.js + Express + PostgreSQL backend

## Run it

Full step-by-step instructions (database setup, seeding, demo accounts and a suggested walkthrough) are in
the README **one level up**, at [`../README.md`](../README.md).

Quick version:

```bash
# 1. backend
cd server
cp .env.example .env      # then set your PostgreSQL password
npm install
npm run seed              # creates tables + demo data
npm start                 # http://localhost:5000

# 2. frontend (second terminal)
cd ..
npm install
npm start                 # http://localhost:3000
```

Demo logins are printed by `npm run seed` (`admin@medsure.in` / `Admin@123`, and
`manufacturer@medsure.in`, `distributor@medsure.in`, `pharmacist@medsure.in`, `customer@medsure.in`
all with `Password@123`).

---

## Blockchain provenance (backend)

Every medicine movement — dispatched, received, split, dispensed — is written as a **transaction** to the
`trace_ledger` table. Those transactions are sealed into **blocks** in `chain_blocks`, which is what makes the
history tamper-evident:

| Piece | Where | What it does |
|-------|-------|--------------|
| Transaction | `trace_ledger` | One supply-chain event; its `hash` covers the event fields **and** the previous transaction's hash |
| Block | `chain_blocks` | Commits to a set of transactions through `merkle_root`, links to the parent through `prev_hash` |
| Block→transaction map | `chain_block_txs` | Which transaction sits at which position inside a block (drives the Merkle proof) |

**How a block is built**

1. Take every transaction that is not yet sealed (usually just the new one).
2. Hash them into a binary **Merkle root** (`sha256(left + right)`, last node duplicated on odd counts).
3. Build the header `{ block_index, prev_hash, merkle_root, nonce, difficulty, sealed_at }`.
4. Increment `nonce` until `sha256(header)` starts with `difficulty` hex zeros — that is the **proof-of-work**.
5. Store the block and map each transaction to it.

Editing any past event therefore breaks the event's own hash, the Merkle root of its block, and every block
hash after it. `sealed_at` is stored as text (not `timestamptz`) so the block hash can be recomputed
byte-for-byte during verification.

**Endpoints** (`/api/chain`, read-only ones are public like `/api/verify`)

| Endpoint | Returns |
|----------|---------|
| `GET /api/chain` | Height, difficulty, head hash, pending transaction count, recent blocks |
| `GET /api/chain/verify` | Full re-computation: every Merkle root, block hash, link and proof-of-work |
| `GET /api/chain/block/:index` | One block with the transactions it sealed |
| `GET /api/chain/medicine/:qrId` | Every block that recorded this package, in order (or its events with `sealed: false` if not yet sealed) |
| `GET /api/chain/proof/:qrId` | Merkle inclusion proof for each event of a package (`409` while the events are still unsealed) |
| `POST /api/chain/seal` | Admin only: seal any transactions still waiting for a block |

**Notes**

- New events are sealed automatically as they are written, inside the same database transaction as the event.
- Appending and sealing take a PostgreSQL advisory lock, so two concurrent writes cannot link to the same
  predecessor (forking the chain) and two servers cannot mine the same block index. A block row and its
  transaction links are written in one transaction: a failure leaves either the whole block or nothing.
- A package whose events exist but are not sealed yet is still reported: `/api/chain/medicine` returns them with
  `sealed: false`, and `/api/chain/proof` answers `409` until a block covers them. Startup seals such leftovers.
- Verification also rejects duplicate or out-of-order slots inside a block, a `tx_count` that disagrees with the
  stored links, and any transaction that no block has sealed yet.
- On startup the server creates the chain tables if the database predates them and seals any unsealed history
  into block 0, so an existing database does not need re-seeding.
- `CHAIN_DIFFICULTY` in `server/.env` sets the work factor (1–6, default `3`). Each block records the
  difficulty it was mined at, so raising it later does not invalidate old blocks.
- Try it: `curl http://localhost:5000/api/chain/verify` and
  `curl http://localhost:5000/api/chain/proof/MED-PCM20260901-002`.
