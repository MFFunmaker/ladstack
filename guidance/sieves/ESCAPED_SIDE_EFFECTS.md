---
name: ESCAPED_SIDE_EFFECTS
applies: Jobs, mail, events, notifications, and HTTP calls started inside a database transaction.
proof: test
scopes: [diff, app]
lens: EXECUTION_PATH
---

# Escaped side effects

- **Discover:** Find every side effect that can occur outside its transaction.
- **Prove:** Demonstrate a side effect that survives a rollback or runs before the commit.
- **Repair:** Bind each side effect to the commit and test the rollback path.
