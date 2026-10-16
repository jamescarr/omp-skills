---
name: distributed-resilience
description: Use when reviewing cross-service calls, retries, timeouts, queues, background jobs, rate limits, or deployment behavior for failure and overload resilience at scale.
---

# Distributed resilience: overload and failure at scale

## When to use

- A change adds or alters a network call, retry, queue consumer, scheduled job, fan-out, or rate limit.
- Asked what happens when a dependency is slow, down, or when traffic spikes.
- Reviewing horizontal scaling, rolling deploys, or multi-replica behavior.

## Checklist

Each item reads: smell -> why it breaks at scale -> fix.

1. **Network call without timeouts** (no connect or total/read timeout, or defaults of 30s+ or infinite) -> one slow dependency pins every caller thread and the failure cascades upstream -> set connect and total timeouts below the caller's own deadline budget, propagate deadlines downstream.
2. **Unsafe retries** (unbounded count, no backoff, no jitter, retrying non-idempotent calls, retries at every layer) -> retry storms multiply load by `attempts^layers` on an already struggling dependency -> bounded attempts (2-3), exponential backoff with full jitter, retry only idempotent operations or those with idempotency keys, a retry budget (e.g. retries <= 10% of requests), retry at one layer only.
3. **Missing idempotency keys on creates and payments** -> retries, redelivery, or double-clicks create duplicates or double charges -> client-supplied idempotency key stored with a unique constraint; return the original result on replay.
4. **No backpressure** (unbounded queues/channels/thread pools, accept-everything servers) -> latency grows without bound and memory is exhausted before any error surfaces -> bounded queues, concurrency limits per dependency, load shedding with 429/503 and `Retry-After`, drop or degrade low-priority work first.
5. **No circuit breaker or bulkhead** -> a failing dependency consumes the shared pool and takes unrelated features down -> circuit breaker with half-open probing, separate pools or semaphores per dependency, graceful fallback (cached or degraded response).
6. **Fan-out tail amplification** (calling `k` services or shards in parallel and waiting for all) -> overall p99 approaches the per-call p99.9 as `k` grows; `P(slow) = 1 - 0.99^k` -> hedged requests, partial results with timeouts, reduce fan-out via batching or caching.
7. **Stateful replicas** (in-memory sessions, local file uploads, local caches treated as truth, in-process schedulers) -> cannot add or remove instances safely, and N replicas each run the "singleton" job -> externalize state (Redis/DB/object storage), leader election or distributed lock (with fencing/lease) for cron and singleton work.
8. **Queue consumers that assume exactly-once** -> at-least-once delivery produces duplicates; one poison message blocks or loops forever -> idempotent handlers, dead-letter queue after N attempts, visibility timeout greater than max processing time, per-message error isolation, bounded concurrency.
9. **No ingress rate limits or tenant fairness** -> one noisy client or tenant starves everyone -> per-client/tenant token buckets at the edge, weighted fair queueing, quotas.
10. **Thundering herd** (all clients retry at the same instant, cache keys expiring together, cron jobs aligned on the minute, mass reconnect after an outage, cold start of all instances) -> synchronized spike overwhelms the backend -> jitter on TTLs, schedules and reconnects; single-flight; staggered startup and warmup; slow-start behind the load balancer.
11. **No graceful shutdown or connection draining** -> rolling deploys drop in-flight requests and spike errors, and consumers lose acks -> handle SIGTERM, deregister from the LB, stop accepting, drain in-flight work up to a deadline, then exit; readiness vs liveness probes configured correctly.
12. **Health checks that hit dependencies** (readiness failing when the DB is slow) -> every replica is marked unready at once and the service goes fully dark -> shallow readiness, dependency state reported separately, degrade instead of dying.

## Quantify

- Retry amplification: `1 + r` per layer, multiplied across layers (3 layers x 3 attempts = 27x on the leaf).
- Tail amplification: with fan-out `k` and per-call slow probability `p`, `P(request slow) = 1 - (1 - p)^k` (k=100, p=1% gives 63%).
- Queue stability: arrival rate must stay below service rate; queue depth grows at `(arrival - service)` per second; time to exhaust memory = headroom / (depth growth x item size).
- Thread/pool occupancy: `in-flight = RPS x latency`; a dependency slowing from 50 ms to 5 s multiplies occupancy by 100.
- Timeout budget: caller deadline >= sum of serial downstream timeouts x attempts; flag budgets that do not add up.
- Blast radius: which user-visible features share the failing pool, queue, or lock.

## Don't flag

- Internal tools, batch scripts, and tests where a failure simply reruns.
- Retries or queues in code that already sit behind a shared, well-configured client or framework policy (verify the policy, do not assume).
- Missing circuit breakers on a single low-traffic dependency with a strict timeout and no shared pool.
- Exactly-once concerns for operations that are naturally idempotent (pure upserts, deletes by key).
- Multi-region or consensus designs that the stated scale does not require.
