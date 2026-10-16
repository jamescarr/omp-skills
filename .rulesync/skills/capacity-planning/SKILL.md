---
name: capacity-planning
description: Use when estimating load, sizing instances, pools, storage, or bandwidth, planning load tests, or turning a scalability concern into numbers such as QPS, headroom, and the first bottleneck.
---

# Capacity planning: put numbers on it

## When to use

- A design or review needs numbers: peak QPS, storage growth, instance count, pool size, bandwidth.
- Asked "how many servers?", "will this handle 10x?", or "where is the bottleneck?".
- Planning or interpreting a load test.
- Findings from other reviews need a threshold ("breaks at ~X").

## Checklist

Each item reads: smell -> why it breaks at scale -> fix.

1. **No stated load model** -> reviews and sizing become guesses -> write down daily active users, requests per user per day, read/write mix, payload sizes, growth rate, and latency target; when the caller gives none, state explicit numeric assumptions and label them.
2. **Sizing on average load** -> traffic is bursty; the average hides peaks -> `peak QPS = daily requests / 86400 x peak factor`, with a peak factor of 2-10x depending on the product (consumer apps with evening spikes sit higher, B2B steady traffic lower).
3. **Pool and thread sizes chosen by feel** -> too small queues requests, too large overloads the DB -> Little's law: `concurrency = throughput x latency`. Example: 500 RPS x 40 ms = 20 concurrent; add headroom, then check the total against downstream limits.
4. **Storage planned for today only** -> disks and indexes fill in months -> `storage = rows/day x row bytes x retention days x index overhead (1.5-3x) x replicas`; add backup and WAL/binlog overhead.
5. **Bandwidth ignored** -> the NIC or egress bill becomes the bottleneck -> `bandwidth = QPS x payload size` (x fan-out if proxied); 1 Gbps ~= 125 MB/s, and keep under ~60% of line rate.
6. **Instance count from theory** -> unmeasured per-instance throughput makes the count meaningless -> `instances = peak / (measured per-instance throughput x target utilization 0.6-0.7)`, plus N+1 (or N+2) redundancy and zone-loss headroom.
7. **Ignoring latency orders of magnitude** -> designs with a remote call in a hot loop cannot meet budget -> keep reference numbers in mind: memory ~100 ns, SSD random read ~100 us, same-DC round trip ~0.5 ms, cross-region 50-150 ms, HDD seek ~10 ms.
8. **Provisioning for exactly the forecast** -> no room for error -> design for 10x growth (architecture should not need rewriting), provision for 2-3x (what you pay for today).
9. **Load tests that lie** -> small datasets fit in cache, closed-loop generators slow down when the server slows (coordinated omission) -> use realistic data volumes and distributions, open-model generators (k6 arrival-rate executors, Gatling open injection, wrk2), warm up first, report p50/p95/p99 and the saturation point (where latency or error rate bends), and test with dependencies in the loop.
10. **No SLOs or capacity signals** -> cannot tell when headroom is gone -> RED metrics for services (Rate, Errors, Duration), USE metrics for resources (Utilization, Saturation, Errors), SLOs with error budgets, and alerts on saturation before errors.

## Quantify

Worked example: 5M requests/day, peak factor 5, 20% writes, 8 KB average response, 200 rows/s written at 1 KB.

- Average QPS = 5,000,000 / 86,400 = ~58. Peak QPS = ~290.
- Bandwidth at peak = 290 x 8 KB = ~2.3 MB/s (~19 Mbps): not a constraint.
- Storage = 200 rows/s x 86,400 = 17.3M rows/day x 1 KB = ~17 GB/day; x 2 index overhead x 3 replicas, 90 days retention = ~9 TB. Retention or partitioning is the real design question.
- Instances: measured 120 RPS per instance at 65% target utilization = 78 effective RPS; 290 / 78 = 3.7 -> 4, plus 1 redundant = 5.
- Concurrency: 290 RPS x 50 ms = ~15 in-flight; a DB pool of 20 per instance x 5 = 100 connections to verify against `max_connections`.

Output template for reviews:

| Assumption | Value | Derived number | Bottleneck | Headroom |
| --- | --- | --- | --- | --- |
| Peak QPS | 290 | 4 instances (+1) | DB write path, ~17 GB/day | 3x before storage plan breaks |

Always finish with the first bottleneck, the load at which it breaks, and the cheapest fix.

## Don't flag

- Capacity questions for internal tools, prototypes, and workloads where the stated user count is tiny and stable.
- Demands for load tests when the change has no plausible performance impact (docs, config text, refactors with unchanged complexity).
- Over-precise numbers: order-of-magnitude is enough; do not invent measured values, label assumptions as assumptions.
- Multi-region or sharding proposals at a load that one well-indexed node handles with 3x headroom.
