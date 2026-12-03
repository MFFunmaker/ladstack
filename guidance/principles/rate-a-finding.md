---
name: rate-a-finding
applies: Before you report a defect that a review, an audit, or a sieve found.
---

# Rate a finding

First check whether the defect can occur in this application. Then rate its effect and its likelihood separately. The effect sets the severity. The two together decide whether you report the defect, and the risk bar decides who acts on it.

**1. Can it occur here?** Your prompt's "The application and its risk bar" section says what the application runs on and lists the conditions that cannot occur. A defect that needs one of them is not a finding, however serious it would be elsewhere: don't report it, don't write a note about it, and don't write a test for it. Give only their count in your summary. For example, in an application with one database and one queue server, a defect that needs a second database or a change of queue connection does not exist.

**2. Effect.** State what one occurrence does to a user or to the business. Include a later effect only when the code shows that it follows with no second failure.

- **Critical:** one occurrence is not acceptable. A person reads, changes, or does something without permission. A step that law or policy requires is skipped, such as consent, acceptance of terms, or age verification. Data is lost, corrupted, or shown to the wrong person. Money is charged or paid wrongly. A requirement marked `critical` is broken.
- **High:** a user cannot complete a task, or acts on a wrong result.
- **Medium:** a user gets an error or a wrong detail, and a retry corrects it.
- **Low:** a user hardly notices it.

Rate a defect in structure or in a test by the failure it lets through, one level lower. For example, a test that cannot fail, on code that checks a permission, lets a Critical failure through, so the test is a High finding.

**3. Likelihood.** List the conditions that the defect needs. Judge each condition by how often the application's real users meet it, at the scale that "The application" describes, not by how unusual it sounds: the minutes after a deployment occur at every deployment, and two managers saving the same record in the same second is rare in a small business.

- `deliberate`: a person who gains from the defect can cause the conditions.
- `routine`: normal use causes them.
- `uncommon`: it needs one unusual condition, which will occur.
- `rare`: it needs two or more unusual conditions at the same time, or a timing that the application's users will almost never meet, and nobody can cause them on purpose.

Likelihood is not confidence. Confidence says whether the defect exists. Likelihood says how often its conditions occur.

**4. Report.**

- Critical or High: report it at every likelihood. A low likelihood never lowers a severity.
- Medium: report it unless it is `rare`.
- Low: report it only when it is `routine`.

Between two levels of severity, choose the higher. Between two levels of likelihood, choose the more frequent. Say why.

Do not describe a defect that you leave out. Give only the count in your summary, for example "Left out: 3 defects, mild or rare."

**5. Who acts on it.** The runner routes each reported finding by the risk bar in your prompt: some are fixed in the run, some go to a person to judge, and the rest are recorded as known limits. A task that fixes findings fixes only those that the bar sends to a fix. For every finding, write `affects` and `trigger` in plain words, for a person who knows the application's screens and emails but not its code:

- `affects`: the feature and what goes wrong there, for whom. Name the screen, the email, or the nightly job.
- `trigger`: who does what, when, and what else must be true, in short steps. Say how often a real business would meet this.

Use no class, method, table, queue, connection, or transaction words in these two fields; put those in `conditions` and `location`.

**Example.** Two defects need the same conditions: an old browser, used in the ten minutes after a deployment, at night. Both are `rare`.

- In the first, a user cannot save a new account name, and the save works on the next attempt. The effect is Medium. Leave it out.
- In the second, a user reaches the application without accepting the terms of service. The effect is Critical. Report it, and do not argue that it is improbable. The bar decides whether it is fixed or goes to a person.

**Example of `affects` and `trigger`.**

- Hard to read: "SendHeldNotices drops a notice when DatabaseNotificationMail::queue throws LogicException inside the claim transaction."
- Plain: affects "A shift change email to an employee is never sent, and nobody sees an error." Trigger "1. A manager changes a published shift. 2. At that moment the email system is down for a few seconds. 3. The hourly resend runs. The resend skips that email for good. This needs an email outage at the exact minute of a change; a small business meets it perhaps once a year."

**Why:** Each reported finding uses the operator's attention, and many small findings hide the important one. But when one occurrence is the full cost, a defect that occurs once in a million requests must still be seen. The bar keeps the rare ones in front of a person instead of in an endless loop of fixes, and the plain words let that person decide.
