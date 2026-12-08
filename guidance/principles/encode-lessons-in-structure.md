---
name: encode-lessons-in-structure
applies: When you catch the same mistake or correction a second time, or when a rule could be checked mechanically.
---

# Encode lessons in structure

When a rule can be checked, check it instead of writing it down again. Instructions get skipped, but a failing check can't be ignored.

- In a Laravel repository the levers are architecture tests (Pest `arch()`), PHPStan rules, a test for the invariant, a database constraint, an enum or value object that makes the bad state unrepresentable, and the done gate in `ladstack.json`.
- When you fix a bug whose whole class a check could catch, add the check if it's in scope, or propose it in `notes`.
- When you notice the same correction a second time, propose encoding it.
- If the lesson needs judgment and can't be encoded, make the instruction more prominent and add an example of the failure.
- If the fix is structural, use only the structural fix. The instruction was the symptom.

**Why:** A check holds for every agent and every run. A sentence only works for a reader who notices it.
