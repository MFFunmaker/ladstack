---
name: RESOURCE_LIFECYCLE
applies: Files, uploads, streams, locks, connections, queued work, or state that two requests or workers can touch at once.
paths: [app/Jobs/**, app/Infrastructure/**, config/queue.php, config/filesystems.php]
pairsWith: [AUDIT, FEATURE_HARDENING]
---

# Resource lifecycle

Every file, stream, lock, and connection is a liability until you can show who creates it, who owns it, and that it's released on every exit path.

- For each owned resource type in scope, build a table: where it's created, who owns it, where it's cleaned up, whether a `finally` guards it, and whether it can leak.
- Check the window between creating a resource and starting the guard that cleans it up.
- If creation partly succeeds, is the partial resource removed?
- Before a delete, close, or unlock, does the code confirm the target is still inside its expected scope, such as its disk, directory, or owner?
- A borrower never deletes, modifies, or extends the life of something it doesn't own.
- For long-lived resources: what's the maximum lifetime, what sweeps them up, and can the sweep race with active use?
- **Concurrency.** Can two requests or workers create, change, or delete the same row or file at once? Protect shared rows with constraints and locks the production database enforces (`lockForUpdate`, unique indexes). Prove them on that engine; the `TEST_PROOF` lens says how.
- **Retries.** A queued job or listener can run twice, so its effect must converge (see `make-operations-idempotent`).

Report leaks, races, and destructive operations that don't check their target, then list the fully guarded resources as clean.
