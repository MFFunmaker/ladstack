---
name: DEPENDENCIES
applies: Adding, upgrading, or removing a Composer or npm package.
paths: [composer.json, composer.lock, package.json, package-lock.json]
pairsWith: [FEATURE_IMPLEMENTATION, FEATURE_HARDENING]
---

# Dependencies

A package is code you didn't write, running with your application's permissions and sometimes at install time.

- **Planned packages** in the punch list's `dependencies` may be installed with their planned constraint.
- **Any other package needs approval.** Before asking, check:
  - advisories for the exact version you would install (`composer audit`, `npm audit`, and the advisory databases);
  - maintenance: the latest release date, the release cadence, open security issues, and the number of maintainers;
  - install-time code: Composer plugins, which need `allow-plugins`, and npm `preinstall`, `install`, and `postinstall` scripts, including in new transitive packages;
  - footprint: the transitive packages it adds, the PHP extensions it requires, and its bundle size for front-end code;
  - whether the framework or an existing dependency already does the job.

  Then return `needs_input` with the findings, the version, and your recommendation.
- Prefer the smallest package that does the job, and follow the repository's constraint style.
- Commit the lockfile with the manifest. Update only the package you're changing, never the whole tree.
- Report every package you added in `dependenciesAdded`, planned or not.
