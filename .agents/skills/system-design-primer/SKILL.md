---
name: system-design-primer
description: Scalable system design reference and structured architecture workflow distilled from Donne Martin's System Design Primer (CC BY 4.0). Covers performance vs scalability, latency vs throughput, CAP theorem, consistency & availability patterns, DNS, CDN, load balancers, reverse proxies, RDBMS vs NoSQL scaling (replication, sharding, federation, denormalization), caching strategies, async queues, REST/RPC, and capacity estimation. Use when designing large-scale systems, evaluating scalability bottlenecks, planning caching/sharding/failover, estimating capacity, or preparing system design specs.
license: CC-BY-4.0
metadata:
  origin: community-adapter
  source: https://github.com/donnemartin/system-design-primer
---

# System Design Primer

Structured playbook and indexed local reference based on **The System Design Primer** by Donne Martin (licensed under CC BY 4.0 — see `reference/LICENSE.txt`).

Use this skill for **scalable architecture decisions, capacity planning, bottleneck diagnosis, and system design walkthroughs**. For implementation-level code patterns or decision logs, pair with:
- `backend-patterns` (REST, service/repo layers, rate limiting, retries)
- `redis-patterns` (Redis data structures, locks, pub/sub, caching implementation)
- `latency-critical-systems` (p50/p95/p99 measurement, hot-path mapping)
- `architecture-decision-records` (recording chosen trade-offs as ADRs)

## 4-Step System Design Workflow

1. **Step 1 — Outline use cases, constraints, and assumptions**
   - Gather functional requirements, actors, and core user flows.
   - Clarify non-functional requirements: read/write ratio, concurrency, peak RPS, latency targets, consistency needs, availability SLA, data retention, offline/edge needs.
   - Run quick back-of-the-envelope sizing (storage growth, RPS, cache working set — see `reference/README.md` `## Appendix`, lines 1577–1799).
2. **Step 2 — Create a high-level design**
   - Sketch end-to-end request and data flow (client → DNS/CDN/Edge → Load Balancer / Reverse Proxy → App Layer → Cache / Queue / Database).
   - Justify every component introduced against a concrete requirement; avoid speculative distributed complexity.
3. **Step 3 — Design core components**
   - Define data model, indexes, partitioning/sharding key, and API contracts.
   - Specify write path, read path, cache strategy (cache-aside, write-through, write-behind, refresh-ahead) + invalidation/TTL, and failure behavior.
4. **Step 4 — Scale the design & address bottlenecks**
   - Identify single points of failure (SPOF), hot partitions, N+1 reads, fan-out storms, and write contention.
   - Apply targeted mitigations: horizontal scaling, read replicas, sharding, CDN/edge caching, async queues with backpressure, active-passive/active-active failover, rate limiting, and monitoring.
   - Explicitly document trade-offs (latency vs consistency, cost vs redundancy, complexity vs operability).

## Quick Trade-Off Cheat Sheet

| Axis | Core Choice | Key Trade-Off |
| --- | --- | --- |
| **Performance vs Scalability** | Optimize single-node hot path vs add nodes | Performance fixes slowness for 1 user; scalability sustains load across N users |
| **Latency vs Throughput** | Optimize time per request vs requests per second | Aim for **maximal throughput with acceptable p95/p99 latency** |
| **CAP Theorem** | **CP** (consistency + partition tolerance) vs **AP** (availability + partition tolerance) | Under network partition, choose rejecting/timing out writes (CP) or serving potentially stale data (AP) |
| **Consistency** | Weak vs Eventual vs Strong | Strong lowers write availability/speed; eventual requires conflict resolution (e.g., LWW, CRDT, versioning) |
| **Availability** | Fail-over (active-passive / active-active) & Replication (master-slave / master-master) | Active-active avoids idle capacity but introduces sync & conflict complexity |
| **Database Scaling** | Federation, Sharding, Denormalization, SQL Tuning, RDBMS vs NoSQL | RDBMS gives ACID/joins; NoSQL scales horizontal write/key-value/doc patterns at the cost of joins/flexible transactions |
| **Caching** | Client, CDN, Web server, DB, App (`cache-aside`, `write-through`, `write-behind`, `refresh-ahead`) | Cache reduces read load/latency; requires explicit TTL, eviction, and stale-write invalidation |
| **Asynchronism** | Message queues, Task queues, Back pressure | Smooths bursts and decouples slow work; requires idempotency, retries, and dead-letter queues (DLQs) |
| **Communication** | HTTP/REST vs RPC vs TCP/UDP | REST is cacheable and interoperable; RPC/gRPC reduces payload overhead for internal services |

## Indexed Local Reference (`reference/README.md`)

Do **not** load the entire 110 KB reference file into context by default. Read only the relevant line range from `.agents/skills/system-design-primer/reference/README.md`:

| Section | Lines |
| --- | --- |
| Index of system design topics | `89–181` |
| How to approach a system design question (4 steps) | `218–286` |
| System design questions & solutions index | `287–352` |
| Performance vs scalability | `412–425` |
| Latency vs throughput | `426–437` |
| Availability vs consistency (CAP) | `438–472` |
| Consistency patterns | `473–498` |
| Availability patterns (fail-over, replication, availability numbers) | `499–580` |
| Domain name system (DNS) | `581–618` |
| Content delivery network (CDN) | `619–659` |
| Load balancer (L4/L7, horizontal scaling) | `660–729` |
| Reverse proxy (web server) | `730–772` |
| Application layer (microservices, service discovery) | `773–807` |
| Database (RDBMS, replication, federation, sharding, denormalization, SQL tuning, NoSQL) | `808–1131` |
| Cache (layers, write/read strategies, eviction) | `1132–1323` |
| Asynchronism (message/task queues, back pressure) | `1324–1369` |
| Communication (TCP/UDP, REST, RPC) | `1370–1559` |
| Security | `1560–1576` |
| Appendix (powers of 2, latency numbers every programmer should know) | `1577–1799` |

## Attribution & License

Reference content in `reference/README.md` is sourced unchanged from [donnemartin/system-design-primer](https://github.com/donnemartin/system-design-primer) by Donne Martin under **Creative Commons Attribution 4.0 International (CC BY 4.0)** (`reference/LICENSE.txt`).
