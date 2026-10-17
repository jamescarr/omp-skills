---
name: event-delivery
description: Use when reviewing code that publishes or consumes messages or events - dual writes and transactional outbox, idempotent consumers, acks and offset commits, ordering, retries and backoff, dead-letter queues, consumer lag and backpressure, and replay - in Kafka, RabbitMQ, or AWS SNS/SQS/EventBridge systems.
---

# Event delivery: guarantees, ordering, and consumers

## When to use

- A diff publishes a message next to a database write, or adds or changes a consumer, handler, or subscription.
- A change touches ack or offset-commit logic, retry or DLQ settings, prefetch, visibility timeouts, or consumer concurrency.
- Asked about lost, duplicated, or out-of-order messages, or growing consumer lag.

## Checklist

Each item reads: smell -> why it breaks -> fix.

1. **Dual write** (commit the DB transaction, then publish; or publish, then commit) -> a crash or broker error between the two loses the event or publishes a phantom for a rolled-back change -> transactional outbox: write the event to an outbox table in the same transaction and relay it with a poller or CDC; or listen to yourself (publish first, then update your own state from your own event).
2. **Assuming exactly-once** -> brokers redeliver after timeouts, rebalances, and crashes, so side effects run twice (double charge, double email) -> idempotent receiver: record the event id in a dedupe/inbox table inside the same transaction as the side effect and skip ids already seen, or make the effect a naturally idempotent upsert keyed by entity id and version.
3. **Ordering assumed but not guaranteed** (no partition or group key; a thread pool fanning out one partition; retries re-published to the tail) -> updates apply out of order and older state overwrites newer -> key by entity for per-key ordering, process one key at a time, carry a sequence number or version and reject stale updates; add a resequencer only where strict order is a business requirement.
4. **Poison messages** (a message that always fails blocks its partition or is redelivered forever) -> one bad payload stalls every message behind it -> bound attempts, then route to a DLQ / parking lot with the error and original metadata; alert on DLQ depth; ship a replay tool.
5. **Retry storms** (immediate requeue/nack loops, tight retry loops inside the handler) -> a downstream outage turns into a hot loop that burns CPU and hammers the dependency -> delayed retry topics or queues with exponential backoff and jitter, a capped attempt count, and the DLQ as the last stage.
6. **Duplicates from competing consumers and rebalances** (offsets committed on a timer or before the side effect, no shutdown hook) -> on rebalance or deploy, in-flight work is redone by the new owner or skipped entirely -> commit offsets or ack only after the side effect completes; drain and commit in a graceful shutdown / partition-revocation hook; keep the receiver idempotent regardless.
7. **No backpressure** (unbounded prefetch, consumer copies messages into an unbounded in-memory buffer or executor queue) -> memory grows with lag until OOM, then the whole buffer is redelivered -> bounded prefetch and batch size, a bounded worker queue, lag alerts, and autoscaling on lag rather than CPU.
8. **Wrong ack timing** -> auto-ack before processing loses the message when the handler crashes; processing longer than the visibility timeout or lease redelivers it to another consumer mid-flight -> manual ack after success; set the visibility/lease timeout above p99 processing time, or extend it while working.
9. **Replay is unsafe** (consumers assume each event arrives once in their lifetime) -> reprocessing from retention or a DLQ redrive resends emails, re-charges cards, or double-counts -> treat replay as a supported path: dedupe external side effects by event id and keep derived state rebuildable.
10. **Fan-out by synchronous loop** (the publisher calls N subscribers or writes N queues one by one) -> latency and failure coupling grow with N, and one slow subscriber blocks the rest -> publish once to a pub-sub topic and let each subscriber own its queue or consumer group.
11. **Correlation lost across async hops** (no trace or correlation header on publish; the consumer starts a fresh trace) -> traces end at the broker, so incidents cannot be followed across services -> propagate W3C `traceparent` (and a correlation id) in message headers and continue the trace in the consumer.

### Stack notes

- **Kafka**: producers need `enable.idempotence=true` and `acks=all` to avoid loss and producer-side duplicates; transactions/EOS cover only Kafka-to-Kafka (consume-transform-produce), never external side effects; processing a poll batch slower than `max.poll.interval.ms` triggers a rebalance and duplicate processing, so bound `max.poll.records`; the cooperative sticky assignor avoids stop-the-world rebalances; Debezium's outbox event router relays an outbox table via CDC; measure lag as log-end offset minus committed offset per consumer group partition.
- **RabbitMQ**: enable publisher confirms or publishes can be lost silently; use manual acks; set `prefetch` with `basic.qos`; use quorum queues for durability; a dead-letter exchange plus `x-delivery-limit` (quorum queues) bounds poison-message redelivery; single active consumer preserves order on one queue; classic and quorum queues cannot be replayed once acked, so use streams when consumers must re-read history.
- **AWS (SNS/SQS/EventBridge)**: SQS standard is at-least-once and unordered; FIFO orders per `MessageGroupId`, dedupes only within a 5-minute window, and has lower throughput limits; set the visibility timeout above processing time (for a Lambda trigger, AWS recommends at least 6x the function timeout); configure a redrive policy to a DLQ with `maxReceiveCount`; enable Lambda partial batch failure (`ReportBatchItemFailures`) so one bad record does not retry the whole batch; use SNS -> SQS for fan-out; EventBridge delivers at least once and supports archive and replay.

## Quantify

- Consumer count: `events/s / per-consumer events/s`, capped by the partition count on Kafka (extra consumers sit idle) and by the number of active message groups on SQS FIFO.
- Recovery time: `lag (messages) / (drain rate - arrival rate)`; when arrival meets or exceeds the drain rate, lag never recovers.
- Duplicates per rebalance: roughly the in-flight, uncommitted messages on the partitions that move (`max.poll.records` or prefetch x partitions moved).
- Lease headroom: p99 processing time x batch size vs the visibility or lease timeout.

## Don't flag

- Fire-and-forget telemetry, metrics, and logs where loss is acceptable and the code or design says so.
- Consumers whose only effect is an idempotent upsert keyed by entity id and guarded by version.
