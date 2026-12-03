# Domains

A domain is a subject where an error costs money or breaks a rule. Read each domain the task names, plus any whose words match what the task touches. Each file lists its hazards, the invariants the code must keep and the tests that prove them, the standards to follow, and the compliance questions to raise.

Never state that code complies with a law or a standard. In the result's `domainChecks`, list each standard you applied, with its source, and each compliance question that applies, with what you found, for a person to answer.

| Domain | Applies when | Words |
| --- | --- | --- |
| [`MONEY`](MONEY.md) | Code that computes, stores, or moves money, pay, paid time, prices, balances, or transactions. | pay, payroll, paid, wage, overtime, price, invoice, payment, refund, balance, charge, fee, tax, currency, billing, money, cost, ledger |
| [`TIME`](TIME.md) | Code that stores, computes, compares, shows, or schedules dates, times, durations, time zones, deadlines, or recurring events. | time zone, timezone, daylight, DST, UTC, local time, deadline, expiry, expires, recurring, recurrence, calendar, cron, duration, timestamp, workweek, overtime, rest day, shift |

Generated from each domain's frontmatter by `scripts/check-guidance.mjs --write`. Edit the domain files, not this table.
