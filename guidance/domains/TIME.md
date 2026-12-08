---
name: TIME
applies: Code that stores, computes, compares, shows, or schedules dates, times, durations, time zones, deadlines, or recurring events.
words: [time zone, timezone, daylight, DST, UTC, local time, deadline, expiry, expires, recurring, recurrence, calendar, cron, duration, timestamp, workweek, overtime, rest day, shift]
---

# Time

Mistakes with time are quiet. The code runs, and the answer is wrong by an hour, a day, or a week, often only on two days a year or in one time zone. Treat every time value as a value with a zone and a meaning, and check every time the code derives, not only the ones it stores.

## Hazards

- **Derived instants.** Every instant computed from a local time: a shift's start and end, its breaks, notice and reminder times, deadlines, cut-offs, and week and month boundaries. Check each one on the spring-forward day (one local hour does not exist) and the fall-back day (one local hour happens twice).
- **Two ways to find one time.** One end found as a start plus a duration, while the other end is found from a local clock time. On the day of a change they disagree, and a part can end outside its whole.
- **The wrong zone.** A local date taken from an instant in the server's zone, in UTC, or in the viewer's zone, instead of the zone of the place where the work happens.
- **Fixed offsets.** An offset such as -07:00 or an abbreviation such as MST, stored or compared in place of a zone name such as America/Denver.
- **Interval ends.** Whether each end is included, whether two intervals that touch overlap, and what midnight at the end of a day means.
- **Lengths.** A day is not always 24 hours, and a week is not always 168 hours of wall-clock time. Hours worked are elapsed time, not the difference of two clock readings.
- **Clock reads.** Reading the clock more than once in one operation, or reading the system clock where the code should take a clock it can be given.
- **Calendar rules.** The first day of the week, pay periods, and fiscal weeks: one rule, in one place. Leap days, the last day of a month, and "every 31st".
- **A check that predicts a save.** A limit on hours, a rest rule, or an overlap check runs before a save and counts the time that the save will leave. When it counts that time in another way than the save makes it, it accepts a save that it must refuse, or refuses a save that it must accept.
- **Times that leave the system.** Emails, exports, and calls to other systems name the zone. They do not rely on the reader to know it.

## Invariants and their tests

- **Every stored instant is in UTC, offset-bearing input is normalized to UTC at the boundary, and every local value carries its zone.** Test: a test that an instant without a zone is refused where values enter the system, and that stored rows round-trip in UTC under a non-UTC PHP default time zone.
- **Every part lies inside its whole.** A break lies inside its shift, and a work period inside its block. Test: build the whole and its parts for every day of a year that has both changes, in each zone the application uses, and assert that each part is inside and has a positive length.
- **Unique local times round-trip cleanly; DST gaps and folds follow one written rule.** Test: unique local times round-trip in both directions; a nonexistent spring-forward time is rejected or normalized to the specified instant; a repeated fall-back time resolves to the specified occurrence and offset, in each zone.
- **A total of hours equals the elapsed time.** Test: a shift that crosses each change.
- **A date range includes exactly the days it names.** Test: the first and the last day, at 00:00 and at 23:59 local time.
- **A check before a save agrees with the time that the save leaves.** Test: for each row of the check's case table (`sieves/CASE_TABLE.md`), derive the proposed result independently; for an allowed write, execute the save and assert readback matches the code that shows or reports it; for a denied write, assert rejection and unchanged persisted state.

## Standards

- Zone names from the IANA time zone database, such as America/Chicago. Source: https://www.iana.org/time-zones
- ISO 8601, in the RFC 3339 profile, for timestamps that other systems read. Source: https://www.rfc-editor.org/rfc/rfc3339
- Store instants in UTC, show them in the zone of the place, and name that zone wherever a person reads the time.
- One written rule for the missing and the repeated hour, in one function. A common rule: a time in the missing hour moves forward by the length of the gap, and a time in the repeated hour means its first occurrence.
- Intervals that include their start and exclude their end, unless the domain says otherwise.

## Compliance questions

Raise these as questions in `domainChecks`. Don't settle them, and don't state that the code complies. Don't raise one that the prompt lists as already raised, or that the owners' answers file answers.

- Which law sets the workweek and the overtime threshold for this workplace? The US Fair Labor Standards Act (FLSA) pays overtime for hours over 40 in a fixed, recurring 168-hour workweek. Some states add daily overtime, such as California after 8 hours in a day. Source: https://www.dol.gov/agencies/whd/overtime
- Do rules on meal breaks, rest periods, or minimum rest between shifts apply where the work happens?
- Does a predictive scheduling or fair workweek law require advance notice of schedules, or extra pay when a schedule changes late? Such laws exist in, for example, Chicago, New York City, Seattle, and Oregon.
- How long must time records be kept? Under the FLSA, payroll records for 3 years and time cards for 2 years. Source: https://www.dol.gov/agencies/whd/fact-sheets/21-flsa-recordkeeping
