---
name: scalability-review
description: Use when reviewing application code, diffs, or designs for hot-path scalability problems such as N+1 queries, unbounded result sets, unbounded memory growth, blocking I/O, quadratic loops, lock contention, or per-row writes.
---

# Scalability review: code hot paths

## When to use

- Reviewing a diff or file on a path that serves user requests, consumes events, or runs batch jobs over growing data.
- Asked "will this scale?", "what breaks at 10x?", or "why is this slow under load?".
- Skip for one-off scripts, tests, and admin-only tooling unless they run in production.

## Checklist

Each item reads: smell -> why it breaks at scale -> fix.

1. **N+1 queries / per-item remote calls in a loop** -> latency is `N x RTT`; a 100-row page becomes 101 round trips and the DB or downstream sees N-fold load -> batch with `WHERE id IN (...)`, join/prefetch, a bulk endpoint, or a dataloader.
2. **Unbounded result sets** (no `LIMIT`, `findAll()`, load-all-then-filter in code) -> memory and latency grow with table size; one big tenant causes OOM -> push the filter into the query, paginate with keyset (`WHERE id > :last ORDER BY id LIMIT n`), or stream a cursor.
3. **Unbounded in-memory growth** (cache or map without TTL/eviction, list appended per request, per-key state never removed) -> heap grows until GC thrash or OOM kill -> bounded LRU/TTL cache, cap collection size, evict on lifecycle end.
4. **Blocking I/O or CPU-heavy work on request/event-loop threads** -> each blocked call pins a thread or stalls the loop, so throughput collapses to `threads / latency` -> async I/O, dedicated pool or `spawn_blocking`, offload to a queue.
5. **O(n^2) or repeated linear scans** (`list.contains` in a loop, nested loops over two collections, re-sorting per request) -> fine at n=100, minutes at n=100k -> build a hash set/map once, sort once, use an index.
6. **Lock contention and hot rows/counters** (global mutex, `UPDATE counters SET n = n + 1` on one row, synchronized singleton) -> throughput serializes at one writer -> shard the counter, batch/aggregate asynchronously, use per-key locks or lock-free structures.
7. **Per-row writes** (insert/update in a loop, one transaction each) -> `N` round trips plus `N` fsyncs -> multi-row insert, batch API, `COPY`, or one transaction per chunk.
8. **Per-request client/connection creation or leaked resources** (new HTTP client, DB connection, regex compile, or thread per call; unclosed streams) -> handshake cost per call, then file-descriptor or port exhaustion -> shared pooled client, compile once, close in `finally`/RAII.
9. **Over-fetching and huge payloads** (`SELECT *`, returning whole object graphs, no response size cap) -> network, serialization, and memory cost scale with width x rows -> select needed columns, DTO projections, field selection, compression, response caps.
10. **High-cardinality logging/metrics in hot loops** (per-item log line, user id or URL as metric label) -> log volume and time-series count explode, and logging I/O becomes the bottleneck -> sample, aggregate, log at the batch boundary, bound label cardinality.

### Stack notes

- **Java/Spring**: JPA lazy associations trigger N+1 on iteration (use `JOIN FETCH`, `@EntityGraph`, or batch size); `@Transactional` spanning remote calls holds a pooled connection for the call's duration; `open-in-view` leaks lazy loading into the web layer.
- **Rust/Tokio**: blocking calls inside `async fn` stall the worker (use `spawn_blocking` or `tokio::fs`); unbounded `mpsc::unbounded_channel` hides backpressure (use bounded channels); holding a `std::sync::Mutex` guard across `.await`.
- **Elixir/BEAM**: one GenServer serving all callers is a serial bottleneck (shard by key, use a `Registry`/`PartitionSupervisor`); large messages are copied between processes (keep shared read-mostly data in ETS or `:persistent_term`); unbounded mailboxes grow silently.
- **Phoenix LiveView, Ecto, Ash**: a LiveView is one process per open tab, so a read in `mount`, `handle_params` or `handle_info` runs once per viewer and blocks that tab (start it with `assign_async`/`start_async`; coalesce reloads driven by PubSub into one per window with `Process.send_after`); `Repo.all` or `Ash.read!` followed by `Enum.group_by`, `Enum.filter` or `Enum.sum` is an unbounded result set (use `group_by` with aggregates, `Ash.aggregate`, `Ash.sum`, `Ash.count`); a query inside a comprehension over months, years or rows is an N+1 (one grouped query); `Ash.read!` without `Ash.Query.select`, like an Ecto query without `select`, loads every column, maps and arrays included; a list kept in assigns is held once per viewer (paginate, or `stream/3`).
- **Node**: sync `fs`/`crypto`/`JSON.parse` of large inputs on the event loop block every request; unbounded `Promise.all` over a big array opens thousands of concurrent calls (use a concurrency limiter).

## Quantify

- Rows or items touched per request: `N`, and round trips per request: `1 + N` for an N+1.
- Latency under the pattern: `N x per-call latency` (same-DC call ~0.5 ms, cross-region 50-150 ms). 200 items x 1 ms = 200 ms before any work.
- Memory: `items x bytes per item` held at once; compare to heap size and concurrent requests.
- Thread/connection occupancy via Little's law: `in-flight = RPS x latency`. A 500 ms blocking call at 100 RPS needs 50 threads.
- Growth rate for leaks: bytes added per request x RPS = bytes per second; divide heap headroom by it for time to OOM.
- State the breaking threshold: "breaks at ~N rows" or "at ~X RPS".

## Don't flag

- Scripts, migrations run once, tests, prototypes, and admin-only paths with known small input.
- Loops over small, bounded collections (enum values, config entries, a page of at most 50 items) when the per-item work is local and cheap.
- Caches that are already bounded by TTL, size, or a fixed key space.
- Micro-optimizations that do not change complexity or round-trip count.
- Risks that only appear beyond 100x the stated or plausible load.
