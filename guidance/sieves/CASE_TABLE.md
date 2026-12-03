---
name: CASE_TABLE
applies: A fix or a change to a condition or a rule whose result depends on two or more inputs, each with a known set of values.
proof: test
scopes: [diff, app]
lens: EXECUTION_PATH
---

# Cases that a fix did not test

A fix tested only for the case in its finding often breaks another case of the same rule. For example, a rule that removes a shift from a person's hours reads the action (keep, cancel, or reassign) and who gets the shift (another person, this person, or a person of another record in the same save). That is nine cases. A fix that is tested for one case can give the wrong result in another, and the next review finds it.

- **Discover:** For each condition or rule in scope, list each input that it reads, and each value that input can have: each action, each kind of record, each role, each person it can apply to, and each place the record can be in the same save. Write the combinations as a table, one row each. For each row, write the result that the spec, the decisions, or the code's documented rules require. Mark each row as tested (name the test), untested, or impossible (say why).
- **Prove:** For an untested row, write a test that enters through the entry point with that combination, and see it give the wrong result.
- **Repair:** Change the rule so that every row gives its required result, and keep one test for each row whose result differs from another row's. When nothing settles the required result of a row, ask; don't choose. Put the table in your notes, so that the next task can read it.
