---
name: MONEY
applies: Code that computes, stores, or moves money, pay, paid time, prices, balances, or transactions.
words: [pay, payroll, paid, wage, overtime, price, invoice, payment, refund, balance, charge, fee, tax, currency, billing, money, cost, ledger]
---

# Money and pay

An error in money or pay costs someone real money, and it often shows only on a payslip or in a reconciliation weeks later. Every path that can add, remove, or move an amount or paid time needs a test, and every change needs a record of who made it and why.

## Hazards

- **Counted twice.** Any path that can add the same paid time or amount twice: two items that overlap, a kept or overridden item that is not checked again when a later edit changes what it overlaps, a job that runs again, a form submitted twice, or a split or copy that keeps the original.
- **Removed after the fact.** Any path that can remove or change paid time or money that is already earned or settled: a cancel, a delete, an edit of a started item, a reassignment, or a recalculation that rewrites history.
- **Totals from different sources.** A total on one page, in an email, and in a report, each computed in its own way, so they disagree.
- **Floating-point amounts.** Binary floating point cannot hold most cents exactly.
- **Rounding at the wrong step.** Rounding each line or rounding the total gives different results. Rounding work time in the employer's favor.
- **Side effects and transactions.** A charge, a payout, or an email that states an amount, sent inside a transaction that can roll back, or after a write that can still fail.
- **Retries without a key.** A payment or a paying job that has no idempotency key.
- **Silent changes.** A change to an amount or to paid time with no record of who, when, the old value, the new value, and why.
- **Pay periods and cut-offs.** Their boundaries are local times; see `domains/TIME.md`.
- **A check that predicts a save.** A check that runs before a save, such as a limit on hours or an amount, counts the state that the save will leave. When it counts that state in another way than the save makes it, it accepts a save that it must refuse, or refuses a save that it must accept.

## Invariants and their tests

- **One person's paid time never overlaps itself.** Test: apply random sequences of create, edit, keep, override, split, reassign, and cancel, and check after each step that no two paid periods of one person overlap.
- **Earned or settled records are never rewritten.** A correction is a new record that refers to the old one. Test: try each change on a started or settled record, and assert the old values remain.
- **Every total equals the sum of its lines, from one source.** Test: the same scenario read through each page, email, and report that shows the total.
- **A retried operation changes nothing the second time.** Test: run it twice with the same key, and assert one charge, one payout, one row, or one email.
- **Every change to an amount or to paid time has an audit entry.** Test: each change path writes one.
- **Amounts are exact.** Test: the rounding rule at its boundaries, such as half a cent, and the sum of many small amounts.
- **A check before a save agrees with the state that the save leaves.** Test: for each row of the check's case table (`sieves/CASE_TABLE.md`), derive the proposed result independently; for an allowed write, execute the save and assert readback matches the code that shows or reports it; for a denied write, assert rejection and unchanged persisted state.

## Standards

- Amounts in integer minor units, such as cents, or in a fixed-precision decimal type. Never binary floating point.
- An ISO 4217 currency code with every amount that can have more than one currency. Source: https://www.iso.org/iso-4217-currency-codes.html
- A written rounding rule (half up, or half to even), applied at one stated step.
- Balances kept as an append-only ledger, with reversals in place of deletes.
- An idempotency key on every payment and on every job that pays or charges.

## Decisions that are questions

A choice that nothing settles about how paid time or an amount is computed or rounded, or that lets the same time or money count twice, is a question for the operator, not a decision. Return it in `questions` with the options and your recommendation, as `principles/decide-or-ask.md` says, and don't list it in `decisions`. A choice the task, the spec, or the punch list's decisions already settle is not a question: follow it, even when another rule seems better.

## Compliance questions

Raise these as questions in `domainChecks`. Don't settle them, and don't state that the code complies. Don't raise one that the prompt lists as already raised, or that the owners' answers file answers.

- Who is the employer for overtime? Under the US Fair Labor Standards Act (FLSA), related businesses can be joint employers, and then the hours worked for each count together. Source: https://www.dol.gov/agencies/whd/flsa
- May recorded work time be rounded? The FLSA allows rounding to the nearest quarter hour only when, over time, it does not cut the hours paid. Source: https://www.ecfr.gov/current/title-29/subtitle-B/chapter-V/subchapter-B/part-785/subpart-C/section-785.48
- Does a reporting-time, call-in, or show-up pay rule apply where the work happens? Some states have one, for example California, New York, and Massachusetts.
- Does the code touch card numbers? If it does, the PCI Data Security Standard (PCI DSS) applies; prefer storing none and using the payment processor's tokens. Source: https://www.pcisecuritystandards.org/
- Which tax rules apply, and which system computes the tax?
- How long must pay and transaction records be kept?
