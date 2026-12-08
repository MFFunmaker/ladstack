---
name: SECURITY
applies: Authentication, authorization, user input, uploads and file paths, secrets, personal data, rate limits, seeded accounts, or security settings that vary by environment.
paths: [app/Application/**, app/Http/**, app/Livewire/**, app/Policies/**, routes/**, config/auth.php, config/session.php, database/seeders/**]
pairsWith: [AUDIT, FEATURE_HARDENING, REVIEW_AND_FIX]
---

# Security surface

Think like an attacker: what can you control, which assumption can you break, and which path leads to an unauthorized read, write, or delete? State the threat model first: the attacker's capability, the protected assets, the trust boundaries, and the abuse goals.

- **Authorize at the point of effect.** For each read and write use case or entrypoint (controller action, Livewire action, job, command), name who can invoke it and confirm the Application use case invokes the authorization decision through its access port and domain policy (`AUTH-03` to `AUTH-05`). Check object-level, scope-level, and point-in-time historical membership authorization (whether visibility depends on current membership or membership on the record's date), verify exact status precedence (`403` coarse admission, `404` missing or out of scope, `403` record action, `409` stale version, `422` domain rule; `AUTH-09`), and verify scoped API tokens cannot escalate to the user's full role. A route-level guard or Policy alone doesn't count (`AUTH-10`). When the work changes sign-in, sessions, tokens, roles, or tenants, read `domains/ACCESS.md` for the hazards and the tests.
- **Scope queries.** Every query that returns user-owned data is scoped to the requesting actor.
- **Use the validated value.** Trace input from the edge to where it's used, and flag any place the raw value replaces the validated one.
- **Files.** Trace every path that reaches `Storage`, a disk, `UploadedFile::store*`, `fopen`, or `unlink` back to its origin. Check traversal, symlinks, trust in writable directories, and that destructive operations confirm their target. Check MIME types by content, and image dimensions before decoding.
- **Abuse.** Rate limits run before the expensive or privileged operation. Unbounded creation by one user is a finding.
- **Secrets and personal data.** Keep secrets out of logs, error responses, client payloads, event/outbox payloads at rest, committed config, and leftover temporary files. Return only the personal fields the viewer is authorized to see for that record, purpose, and date. When the work adds a field about a person, a copy of such data, or a recipient of it, read `domains/PERSONAL_DATA.md`.
- **Seeded accounts and defaults.** Demo and seeded logins don't share one password across roles, and can't be created in production. Security settings such as debug mode, cookies, sessions, CORS, and HTTPS don't relax just because the environment isn't named `production`; check what staging or a misnamed environment gets.
- Don't report risks Laravel's defaults already handle unless the code bypasses them. Do report internal code-path mistakes, not only external attacks.
- Don't run destructive exploits or expose real secrets while proving a finding.
