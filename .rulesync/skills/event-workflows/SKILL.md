---
name: event-workflows
description: Use when reviewing multi-step or cross-service flows built on events or messages - choreography vs orchestration, sagas and compensation, timeouts, request-reply over messaging, CQRS projections and read models, and event sourcing - in Kafka, RabbitMQ, or AWS systems.
---

# Event workflows: sagas, CQRS, and event sourcing

## When to use

- A business flow spans several services or steps connected by events or commands (checkout, onboarding, fulfillment).
- A diff adds a saga, process manager, workflow definition, projection, read model, or event-sourced aggregate.
- Asked whether to choreograph or orchestrate, how to roll back across services, or why a read model is stale.

## Checklist

Each item reads: smell -> why it breaks -> fix.

1. **Choreography with no visible flow** (each service reacts to the previous one's event; the flow exists only in people's heads) -> once more than ~4 services react in a chain, or the flow needs timeouts or compensation, nobody can tell where an order is stuck or change the flow safely -> orchestrate with a process manager or workflow engine that owns state, timeouts, and compensation; keep pure choreography for simple fan-out where reactions are independent.
2. **Distributed transactions or 2PC across services** (XA, locks held across remote calls, "all or nothing" across APIs) -> blocking, coordinator failure, and lock hold time couple the availability of every participant -> saga: a sequence of local transactions, each with a compensating action; flag steps without a compensation, and non-compensable steps (charge a card, send an email, ship) placed before compensable ones - order pivot steps last.
3. **Saga state with no timeouts or deadlines** (waiting for a reply event that may never come) -> the flow hangs forever and reserved stock, holds, or locks stay taken -> a deadline timer per step, escalation or retry, and a terminal failed/compensated state that is visible and alertable.
4. **Synchronous request chains disguised as events** (publish, then block a thread waiting for a reply event) -> all the coupling of a synchronous call plus broker latency, thread exhaustion, and no timeout semantics -> request-reply with a correlation id, a reply channel, and a timeout handled asynchronously; or make a plain synchronous call when the caller needs the answer now.
5. **Event sourcing pitfalls** -> long streams rehydrate slowly without snapshots; reads that query the event store are slow and couple readers to the write model; edited events destroy the audit trail; schema changes break old events -> snapshot every N events, serve all reads from projections, keep events immutable (correct with a compensating event), and upcast old versions on read.
6. **CQRS projections without operability** -> with no rebuild path a bug corrupts the read model permanently; non-idempotent handlers double-count on redelivery; users do not see their own writes; lag grows unseen -> rebuild from the log into a new table and swap; idempotent handlers keyed by event id or stream position; return a version from the write and let the UI/API wait or poll until the projection reaches it; monitor projection lag.
7. **Temporal coupling** (a consumer calls the producer back for data on every event) -> the consumer fails whenever the producer is down or slow, and the producer takes a load spike after each publish -> carry the needed state in the event, or let the consumer maintain its own local copy.
8. **Shared database between services as the integration mechanism** (services read or write each other's tables, or poll a shared table for "events") -> schema changes break other services silently; no contract, no ownership -> each service owns its data and publishes events or exposes an API; use CDC with an outbox when legacy tables must remain the source.
9. **Missing correlation and causation ids** -> a failed flow cannot be reconstructed across services and retries -> carry a correlation id for the whole flow and a causation id (the triggering message id) on every message, and log both.
10. **Testing gaps** -> producer changes break consumers in production; duplicate and out-of-order delivery are never exercised -> consumer-driven contract tests for event schemas; tests that deliver duplicates, reorder events, and expire step timeouts.

### Stack notes

- **Kafka**: Kafka Streams keeps state in local state stores backed by changelog topics (restore time grows with state size; standby replicas shorten failover); re-keying before a join or aggregation creates a repartition topic, which costs an extra write and read of every record; compacted topics make good projection sources because they hold the latest value per key; Debezium CDC derives events from legacy databases without changing their code.
- **RabbitMQ**: request-reply uses `reply_to` plus `correlation_id`, with direct reply-to (`amq.rabbitmq.reply-to`) to avoid a queue per request; delayed retries and saga timeouts use the delayed-message exchange plugin, or a per-queue TTL plus a dead-letter exchange that routes back to the work queue.
- **AWS (SNS/SQS/EventBridge)**: Step Functions orchestrates sagas - Standard workflows for long-running flows with exactly-once step execution and full history, Express workflows for high-volume flows of at most 5 minutes with at-least-once (async) execution; EventBridge Scheduler fires one-time saga deadlines; EventBridge Pipes connects a source to a target with filtering and enrichment without glue code.

## Quantify

- End-to-end latency: `saga steps x per-step p99` as a quick upper bound on end-to-end p99, plus one broker hop per step.
- Compensation rate: compensated flows / started flows; a rising rate signals a failing step, not a healthy rollback.
- Projection lag in seconds vs the UX staleness budget (how stale a read model users tolerate before it looks broken).
- Rehydration cost: events per stream vs the snapshot interval; load time is `events since last snapshot x per-event apply time`.

## Don't flag

- Single-service workflows that use one local database transaction.
- CRUD services with no cross-service invariants.
