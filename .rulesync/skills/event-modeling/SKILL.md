---
name: event-modeling
description: Use when designing or reviewing event and message contracts - event names, payload shape, thin vs fat events, schemas and schema evolution, envelope metadata, partition or routing keys, payload size, and PII - in Kafka, RabbitMQ, or AWS SNS/SQS/EventBridge systems.
---

# Event modeling: events, contracts, and schemas

## When to use

- A diff adds or changes a published event or message type, its schema, its key, or its headers.
- Designing what a service publishes, or choosing between thin events, fat events, and event sourcing.
- Asked whether a schema change is safe for existing consumers.
- Skip for events that never leave one process.

## Checklist

Each item reads: smell -> why it breaks -> fix.

1. **Commands published as events, or events named as imperatives** (`CreateInvoice` on a shared topic, `SendEmail` broadcast to everyone) -> consumers cannot tell a fact from a request; several handlers act on one command, or none owns it -> name events as past-tense facts the producer owns (`OrderPlaced`); send commands to exactly one owner on a point-to-point channel.
2. **CRUD-shaped events with no business meaning** (`OrderUpdated` carrying the whole row, `EntityChanged`) -> consumers reverse-engineer intent by diffing fields and break whenever the table changes -> one event per business fact (`OrderShipped`, `AddressCorrected`) carrying the fields that fact changed.
3. **Event style chosen by accident** -> thin event notification makes every consumer call back to the source, coupling them to its availability and hitting it with a load spike after each publish; fat event-carried state transfer leaves consumers with stale copies and needs versioned full state; event sourcing makes the log the system of record -> choose deliberately per event: notification for low-volume triggers, event-carried state with a version or sequence number when consumers keep local copies, event sourcing only when the history itself is the product.
4. **Domain events leaking as integration events** (internal aggregate events published straight to a shared topic) -> every refactor of the internal model becomes a breaking change for other teams -> translate to a separate, stable integration contract at the service boundary; keep internal events internal.
5. **Breaking schema changes** (removed or renamed field, changed type or meaning, new required field) -> old consumers fail to deserialize or silently misread; replayed history no longer parses -> allow only additive, optional changes on an existing type; enforce them with a schema registry in BACKWARD or FULL compatibility mode; for a real break publish a new versioned type (`OrderPlaced.v2`) alongside the old one and upcast old events on read.
6. **Missing envelope metadata** -> no dedupe, no tracing, no routing without parsing the body, no way to tell versions apart -> require event id, type, version, source, time, correlation and causation ids, and subject/partition key; reuse the CloudEvents attributes `id`, `source`, `type`, `specversion`, `time`, `subject` instead of inventing names.
7. **Wrong or missing partition/ordering key** (null or random key, key on tenant when order matters per order) -> events for one entity land on different partitions and reorder; a low-cardinality or celebrity key creates one hot partition -> key by the entity whose order matters (order id, account id); check key cardinality and skew, and flag hot keys.
8. **Large payloads and blobs in messages** (documents, images, full object graphs) -> broker size limits, slow replication, and memory pressure on every consumer -> claim check: store the payload in object storage and publish a reference plus the fields consumers route on.
9. **PII in immutable logs** (emails, addresses, card data in retained or compacted topics and archives) -> erasure requests cannot be honored because published events cannot be edited -> crypto-shredding (encrypt with a per-subject key, delete the key to erase) or publish references to PII held in a deletable store.
10. **Ambiguous timestamps** (local time, no zone, one field serving both meanings) -> windowing, ordering, and late-data logic disagree across consumers -> separate event time (when it happened) from processing/publish time, both in UTC (ISO 8601 with `Z` or epoch milliseconds).

### Stack notes

- **Kafka**: Schema Registry compatibility (BACKWARD, FORWARD, FULL, and their `_TRANSITIVE` variants) is set per subject, so check the subject's mode before changing a schema; the record key determines the partition, so changing the key or the partition count remaps keys and breaks per-entity ordering across the change; compacted topics need a non-null key, and deletes are tombstones (null value) that must be produced explicitly.
- **RabbitMQ**: use message properties as the envelope (`message_id`, `correlation_id`, `type`, `content_type`, `timestamp`, a header for the version) instead of duplicating them in the body; adopt one routing key naming convention (`<domain>.<entity>.<event>`, e.g. `sales.order.placed`) so topic-exchange bindings stay predictable.
- **AWS (SNS/SQS/EventBridge)**: EventBridge rules match on `source` and `detail-type`, so make them stable, namespaced conventions (`com.acme.orders`, `OrderPlaced`) and register schemas in the EventBridge schema registry; on SNS/SQS put routing and filter fields in message attributes and the payload in the body; SQS caps a message at 256 KB, so use the extended client library (S3 claim check) for anything larger.

## Quantify

- Bandwidth: `payload bytes x events/s` per topic, multiplied by the replication factor and by the number of consumer groups or subscriptions reading it.
- Schema change blast radius: the count of consumer groups, queues, or subscriptions bound to the event type; each is a team or deploy that must tolerate the change.
- Log storage: `events/s x payload bytes x retention seconds x replication factor`; for compacted topics, `distinct keys x latest payload size`.
- Hot key check: the top key's share of traffic vs `1 / partitions`; a key carrying several times that share pins one partition.

## Don't flag

- Internal in-process events inside one service (domain event dispatch, mediator notifications) that never cross a process boundary.
- Prototypes and spikes that nothing consumes yet.
- Events with a single consumer owned by the same team in the same deploy unit, where contract and consumer change together.
