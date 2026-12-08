# Domains

A domain is a subject where an error costs money or breaks a rule. Read each domain the task names, plus any whose words match what the task touches. Each file lists its hazards, the invariants the code must keep and the tests that prove them, the standards to follow, and the compliance questions to raise.

Never state that code complies with a law or a standard. In the result's `domainChecks`, list each standard you applied, with its source, and each compliance question that applies, with what you found, for a person to answer.

These files are not legal advice, and a provision in them can be out of date. The [README](../../README.md#the-domain-guidance-is-not-legal-advice) of LAD Stack states what that means for a reader.

| Domain | Applies when | Words |
| --- | --- | --- |
| [`ACCESS`](ACCESS.md) | Code that signs a person in, keeps or ends a session, issues or checks a token, or decides who can see or change a record, including roles, permissions, tenants, invitations, and impersonation. | login, log in, logout, sign in, sign-in, sign up, registration, password, passwords, passkey, authentication, authenticate, authorization, authorize, unauthorized, permission, permissions, role, roles, RBAC, tenant, tenants, session, sessions, token, tokens, API key, two-factor, 2FA, MFA, OAuth, SSO, impersonate, impersonation, invitation, invite, admin, administrator, membership, access control, access policy, access port |
| [`MONEY`](MONEY.md) | Code that computes, stores, or moves money, pay, paid time, prices, balances, or transactions. | pay, payroll, paid, wage, overtime, price, invoice, payment, refund, balance, charge, fee, tax, currency, billing, money, cost, ledger |
| [`PERSONAL_DATA`](PERSONAL_DATA.md) | Code that adds or changes a field about a person, copies such data to a log, an export, a cache, a search index, or an event, sends it to another party, sets how long it is kept, records a person's consent, or answers a person's request for their data. | personal data, personal information, PII, GDPR, CCPA, HIPAA, COPPA, privacy, consent, data subject, erasure, right to be forgotten, anonymize, anonymise, anonymization, pseudonymize, pseudonymise, redact, retention, email address, phone number, date of birth, birth date, home address, postal address, social security, SSN, national ID, passport number, IP address, geolocation, location data, biometric, health data, medical, cookie, cookies, tracking pixel, analytics, user profile, opt out, opt-out, unsubscribe, newsletter, marketing email, export, delete account, account deletion, minors, parental consent, audit log, activity log, customer data, employee data, user data, contact details |
| [`TIME`](TIME.md) | Code that stores, computes, compares, shows, or schedules dates, times, durations, time zones, deadlines, or recurring events. | time zone, timezone, daylight, DST, UTC, local time, deadline, expiry, expires, recurring, recurrence, calendar, cron, duration, timestamp, workweek, overtime, rest day, shift |

Generated from each domain's frontmatter by `scripts/check-guidance.mjs --write`. Edit the domain files, not this table.
