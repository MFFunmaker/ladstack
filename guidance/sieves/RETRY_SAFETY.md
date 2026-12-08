---
name: RETRY_SAFETY
applies: Jobs, listeners, webhooks, commands, and form submissions that can run twice.
proof: test
scopes: [spec, diff, app]
lens: RESOURCE_LIFECYCLE
---

# Retry safety

- **Discover:** Find every operation that is unsafe to retry.
- **Prove:** Demonstrate duplicate or conflicting side effects under replay.
- **Repair:** Make retries safe through idempotency or deduplication and test concurrent execution.
