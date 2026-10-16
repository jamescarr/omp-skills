---
name: enterprise-integration-patterns
description: Use when designing or reviewing messaging integrations - channels, message types, routing, transformation, endpoints, and operational controls - to name the Enterprise Integration Pattern (Hohpe & Woolf) a design implements or needs, in Kafka, RabbitMQ, AWS SNS/SQS/EventBridge, Spring Integration, or Apache Camel.
---

# Enterprise integration patterns: choosing the right pattern

## When to use

- A diff adds or changes a queue, topic, exchange, routing rule, transformer, adapter, or consumer endpoint.
- A design connects systems through messaging and the right pattern, or a hand-rolled version of one, is unclear.
- Asked "how should these systems talk?", or reviewing Camel routes, Spring Integration flows, or EventBridge rules.

## Checklist

Each item reads: smell -> why it breaks -> fix.
Pattern names follow Hohpe & Woolf, *Enterprise Integration Patterns*; each fix names the pattern to use.

**Channels**

1. **A queue where several systems need every message, or a topic for work meant for one handler** -> subscribers steal each other's messages, or every instance processes the same job -> Point-to-Point Channel for work done once; Publish-Subscribe Channel when every subscriber needs every message.
2. **Failed or unparseable messages dropped, only logged, or retried forever** -> silent data loss or a blocked channel -> Dead Letter Channel for messages that cannot be delivered or processed after bounded attempts; a separate Invalid Message Channel for messages that fail validation, so bad producers are visible and their messages are not retried.
3. **Non-persistent queues or unconfirmed publishes for business data** -> a broker restart or failover loses messages -> Guaranteed Delivery: durable channels, persistent messages, publisher confirms, replication.
4. **Application code tied to broker client APIs or to another system's database; ad-hoc scripts copying between brokers** -> every application speaks messaging differently, and the copies drop or duplicate -> Channel Adapter at the edge of each application; Messaging Bridge between broker clusters; a Message Bus (shared channels, envelope, and conventions) when many applications integrate.

**Construction**

5. **One message type used for intents, data transfer, and notifications** -> receivers cannot tell whether to act, store, or react -> pick one per type: Command Message (one receiver, do this), Document Message (here is data), Event Message (this happened).
6. **Replies sent to a hard-coded queue, or matched to requests by arrival order** -> replies reach the wrong caller or mismatch under concurrency -> Request-Reply with a Return Address (reply-to) in the request and a Correlation Identifier copied into the reply.
7. **Time-sensitive messages processed after they stop mattering** (quotes, one-time codes, price ticks) -> a backlog turns into stale actions -> Message Expiration (TTL), with expired messages routed to the dead letter channel.

**Routing**

8. **Routing by `if/else` in every consumer, or many near-duplicate queues** -> each consumer re-implements routing, and a change needs N deploys -> Content-Based Router to send each message to the right channel; Message Filter to drop what a consumer does not want; Dynamic Router when destinations register at runtime.
9. **Publisher loops over a hard-coded destination list** -> adding a recipient is a code change, and one failure blocks the rest -> Recipient List computed from configuration or rules; a pub-sub channel when every subscriber gets everything.
10. **Batch messages processed as one unit** (one message with 10k line items) -> one bad item fails the batch, and nothing runs in parallel -> Splitter into one message per item, carrying a correlation id, sequence number, and sequence size for reassembly.
11. **Aggregator that completes only when all parts arrive** -> one lost part keeps the group open forever, and memory grows with open groups -> Aggregator with explicit completion conditions - count, timeout, and predicate - always including a timeout, plus a policy for partial results; flag any aggregator without a timeout.
12. **Consumers assume order on a channel that reorders** (parallel consumers, retries, several partitions) -> updates apply out of order -> Resequencer buffering by sequence number with a gap timeout, only where order is required.
13. **Fan-out queries made as sequential calls** (ask N suppliers for quotes in a loop) -> latency is the sum, and one slow supplier blocks the answer -> Scatter-Gather: broadcast the request, then aggregate replies with a timeout and a best-so-far result.
14. **Multi-step pipelines hard-coded per message type, or long flows with branching and state spread across consumers** -> every new variant is a code change, and nobody owns the flow state -> Routing Slip when each message carries its own list of steps; Process Manager when the next step depends on intermediate results, timeouts, or compensation.
15. **Smart broker** (business rules, transformations, and orchestration living in the ESB or broker configuration) -> a central team becomes the bottleneck, and logic cannot be tested outside the broker -> limit the Message Broker to hub routing: smart endpoints, dumb pipes; move business logic into the owning services.

**Transformation**

16. **Transport or protocol headers mixed into the business payload** -> the payload changes whenever the transport does -> Envelope Wrapper that adds and removes transport metadata at the boundary.
17. **Enrichment by a remote call per message without caching or timeouts** -> the consumer inherits the enrichment service's throughput and availability -> Content Enricher with a cache, timeout, and fallback; or event-carried state so the data arrives with the message.
18. **Full internal records published when consumers need a few fields, or large payloads inline** -> sensitive fields leak, consumers couple to internals, and big messages hit size limits -> Content Filter to strip to the needed fields; Claim Check to store the payload and send a reference.
19. **Every consumer parses every partner format** -> format handling is duplicated across consumers -> Normalizer: route by format to one translator per format and emit a single common format.
20. **Enterprise-wide Canonical Data Model shared by every team** -> each change needs every team's agreement, and the model grows into a lowest-common-denominator blob -> keep models per domain or bounded context with Message Translators at the boundaries; use a Canonical Data Model only within a bounded set of integrations.

**Endpoints**

21. **Business code calling broker APIs directly and mapping domain objects to messages inline** -> the broker choice leaks everywhere, and the code is hard to test -> Messaging Gateway exposing a domain interface (`orders.place(order)`); Messaging Mapper translating between domain objects and messages.
22. **Receive, update the DB, and ack as separate non-atomic steps** -> a crash between steps loses or duplicates work -> Transactional Client: tie the receive/ack or publish to the local transaction (an outbox for publishes; ack after commit plus an Idempotent Receiver for consumes).
23. **Polling a queue or table in a tight loop, or an event-driven consumer with no flow control** -> wasted calls and added latency, or overload -> Event-Driven Consumer (push with bounded prefetch) for steady streams; Polling Consumer (long polling, batches) when the consumer must control its pace.
24. **One consumer instance on a high-volume queue, or a hand-rolled thread-pool dispatcher** -> throughput is capped at one instance, and routing to workers is ad hoc -> Competing Consumers on one point-to-point channel to scale out; Message Dispatcher when one consumer must hand messages to specific performers.
25. **Consumers receiving and discarding most messages from a shared channel** -> wasted throughput and cost -> Selective Consumer (selector or subscription filter) so the broker filters before delivery.
26. **Subscriber misses messages while it is down** (non-durable subscription, auto-delete queue) -> gaps after every deploy -> Durable Subscriber.
27. **Handler unsafe under redelivery** -> duplicates on retries and rebalances -> Idempotent Receiver: dedupe by message id or make the effect idempotent.
28. **Service logic written against the messaging API** -> the service cannot be called synchronously or tested without a broker -> Service Activator: a thin adapter that receives the message and invokes a plain service method.

**System management**

29. **No way to change routing, pause consumers, or inspect flows at runtime** -> every operational action is a redeploy -> Control Bus for management commands and status on its own channel; Detour to route messages through extra steps (validation, debugging) switched on from the control bus.
30. **Debugging by adding log lines to producers** -> invasive, incomplete, and gone when needed -> Wire Tap copying messages to a side channel; Message History recording each hop on the message; Message Store keeping copies for audit and replay.
31. **Request-reply services with no per-request monitoring** -> slow or failing replies go unnoticed -> Smart Proxy that intercepts requests and replies to measure them and forwards each reply to the original return address.
32. **No production health check of the messaging path** -> broken routes are discovered by customers -> Test Message injected periodically, verified at the end of the flow, and filtered out before business effects.
33. **Leftover test or bad-deploy messages contaminating a channel** -> consumers process junk or stall on it -> Channel Purger, scoped and logged, used in test setup and recovery runbooks, never as routine error handling.

### Stack notes

- **Kafka**: topics are publish-subscribe channels; consumer groups give competing consumers within a group and durable subscribers across groups; Kafka Streams or ksqlDB implement content-based router, filter, splitter, and aggregator (a windowed aggregation's grace period is its completion timeout); Kafka Connect source and sink connectors are channel adapters; MirrorMaker 2 is a messaging bridge.
- **RabbitMQ**: exchange types map to routing - direct = selective consumer / content-based routing by key, topic = pattern routing, fanout = publish-subscribe, headers = content-based router on headers; a DLX is a dead letter channel; per-message or per-queue TTL is message expiration; Shovel and Federation are messaging bridges.
- **AWS (SNS/SQS/EventBridge)**: SNS = publish-subscribe channel; SQS = point-to-point channel with competing consumers; EventBridge rules = content-based router and message filter; SNS subscription filter policies = selective consumer; Step Functions Map = splitter and Parallel = scatter-gather.

Spring Integration and Apache Camel implement this catalog directly (splitter, aggregator with completion timeout, recipient list, routing slip, idempotent consumer, wire tap): prefer their built-in EIP components over hand-rolled routing.

## Quantify

- Latency: `hops per message x per-hop latency`, plus the call latency of every Content Enricher on the path.
- Aggregator memory: `open groups x group size x message size`, held until completion or timeout; open groups is roughly `new groups/s x time to completion`.
- Recipient list or pub-sub egress: `fan-out x message size x messages/s`.

## Don't flag

- Point integrations with exactly one producer and one consumer where a direct call is simpler.
- A pattern implemented under a different name, or hand-rolled, when its behavior is correct (bounded, idempotent, observable).
