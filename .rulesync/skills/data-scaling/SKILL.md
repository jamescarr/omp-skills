---
name: data-scaling
description: Use when reviewing queries, schema changes, migrations, indexes, pagination, caching, replicas, connection pools, or table growth for scalability at 10x-100x data volume or traffic.
---

# Data scaling: storage, queries, and caches

## When to use

- A diff adds or changes a query, index, migration, cache, pagination scheme, or connection pool setting.
- A table, partition, key, or queue is expected to grow by 10x or more.
- Asked why the database is slow, hot, locked, or out of connections.

## Checklist

Each item reads: smell -> why it breaks at scale -> fix.

1. **New query without a supporting index** -> sequential scan cost grows linearly with table size; latency and DB CPU climb as data grows -> add an index whose composite column order matches equality predicates first, then range, then `ORDER BY`; verify with `EXPLAIN (ANALYZE, BUFFERS)` on production-sized data.
2. **`OFFSET` pagination** -> deep pages scan and discard `offset` rows, so page 10,000 costs 10,000x page 1 -> keyset pagination on a unique, indexed sort key (`WHERE (created_at, id) < (:c, :i) ORDER BY created_at DESC, id DESC LIMIT n`).
3. **Write amplification from too many indexes** -> every insert/update maintains each index; write throughput drops and storage balloons -> drop unused and redundant (prefix-covered) indexes; use partial indexes; check usage stats before adding.
4. **Locking migrations and single-transaction backfills** (`ALTER TABLE` rewrite, `NOT NULL` with default on old engines, `CREATE INDEX` without `CONCURRENTLY`, `UPDATE` of millions of rows) -> long exclusive locks block traffic and bloat WAL/undo -> online schema change tools, `CREATE INDEX CONCURRENTLY`, add nullable column then backfill in small batches with throttling, then add the constraint.
5. **Hot keys and hot partitions** (monotonic keys such as timestamps or auto-increment as shard/partition key, celebrity rows, single counter row) -> all load lands on one shard, page, or row -> hash or composite shard keys, random/UUIDv7-with-prefix suffixes, split counters into N slots and sum on read.
6. **Cache-aside without discipline** -> missing TTL serves stale data forever; synchronized expiry causes stampedes; no invalidation on write causes inconsistency -> TTL with jitter, request coalescing / single-flight or soft-TTL refresh, invalidate or update on write, and measure hit rate (a cache under ~80% hit rate on a hot path deserves scrutiny).
7. **Read-replica lag breaking read-your-writes** -> a user writes then reads from a stale replica and sees old data -> route reads after writes to the primary for a window, pin by session or LSN, or accept and document eventual consistency.
8. **Connection pool math** -> `pool size x app instances` can exceed DB `max_connections`; long or idle-in-transaction sessions pin connections -> size pools from Little's law, put a pooler (PgBouncer, RDS Proxy) in front, set statement and idle-in-transaction timeouts, keep transactions short and free of remote calls.
9. **Unbounded tables** (events, audit logs, sessions, outbox) -> table and index size, vacuum time, backup time, and query time grow forever -> time-based partitioning, retention policy with drop-partition instead of mass `DELETE`, archive to cold storage.
10. **Blobs in the database** (images, documents, large JSON) -> bloats buffer cache, backups, and replication -> store in object storage, keep a key and metadata in the DB.
11. **Unbounded `IN` lists, large transactions, and wide rows** -> parameter limits, plan flips, and lock hold time -> chunk IN lists (hundreds, not tens of thousands), keep transactions small, split rarely read wide columns out.
12. **Counting and aggregating on demand** (`COUNT(*)` over big tables, live leaderboards) -> full scans per request -> maintain materialized counters or rollups, approximate counts where acceptable.

## Quantify

- Table size: `rows/day x avg row bytes x retention days x (1.5 to 3 for index overhead) x replicas`.
- Query cost: rows examined vs rows returned from `EXPLAIN ANALYZE`; ratio above ~100:1 signals a missing or wrong index.
- Index fit: working set (hot data + indexes) vs RAM; once it exceeds RAM, random reads cost ~100 us (SSD) instead of ~100 ns.
- Connections: `instances x pool size` against `max_connections` minus headroom for admin and replicas.
- Pagination: cost of page `k` = `k x page size` rows scanned with OFFSET, constant with keyset.
- Cache: expected DB load = `RPS x (1 - hit rate)`; a drop from 95% to 90% doubles it.
- Backfill duration: `rows / (batch size x batches per second)`; confirm replica lag stays within bounds during it.

## Don't flag

- Small, bounded reference tables (countries, feature flags, enums) without indexes.
- One-off analytics queries on a replica or warehouse, and admin-only reports.
- Migrations on tables that are known to be small or not yet in production.
- `OFFSET` on admin screens with a small, capped page depth.
- Premature sharding or partitioning when a missing index or a cache is the actual fix.
