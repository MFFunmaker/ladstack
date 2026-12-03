---
name: PERFORMANCE
applies: Hot paths, list pages, queries, loops over data, file or image processing, queues, caching, or logging on error paths.
paths: [app/Livewire/**, app/Infrastructure/**, app/Jobs/**]
pairsWith: [AUDIT, FEATURE_HARDENING]
---

# Performance and operations

Start from the complaint or the hot path, not a checklist. State one hypothesis about the dominant cost before tracing, and revise it when the evidence disagrees.

- Look for multiplying costs first: N+1 relation loads, repeated queries or decoding, Livewire render and hydration churn, blocking I/O under a lock, synchronous network calls in a request, and oversized payloads.
- For every Eloquent path in scope, check for N+1 loads, columns and rows the caller never uses, and unbounded result sets on list pages.
- For every loop over data, check the maximum iterations, the memory allocated per iteration, and whether it's released.
- For every file operation inside a transaction, check how long a lock is held during slow I/O.
- Every log line on an error path names the operation, the target, and the underlying error.
- For every behavior driven by config, check what happens when the key is missing or malformed.
- A cache needs an owner, an invalidation story, and a reason it beats fixing the query.
- Label each claim as measured, high-confidence risk, dependent on workload or environment, or hypothesis needing measurement. Keep optional optimizations apart from required fixes, and don't trade clarity for small wins.

Name the measurement that would prove or refute each finding, and say whether it confirmed, weakened, or falsified your hypothesis.
