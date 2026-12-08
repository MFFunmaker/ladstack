---
name: CLOCK_READS
applies: Deadlines, schedules, expiry, time zones, and date ranges.
proof: test
scopes: [spec, diff, app]
lens: EXECUTION_PATH
---

# Clock reads

- **Discover:** Find every decision that reads the clock.
- **Prove:** Demonstrate a wrong decision at a time boundary or between two clock reads.
- **Repair:** Read the time once per decision, in an explicit zone, and test each boundary.
