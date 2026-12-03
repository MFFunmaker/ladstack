---
name: STUCK_WORKFLOWS
applies: Workflows with pending, processing, or waiting states.
proof: argument
scopes: [spec, diff, app]
lens: EXECUTION_PATH
---

# Stuck workflows

- **Discover:** Find every workflow that can become permanently stuck.
- **Prove:** Demonstrate a reachable state with no viable path to completion or recovery.
- **Repair:** Introduce recovery, timeout, or termination paths and test eventual resolution.
