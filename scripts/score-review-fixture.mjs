#!/usr/bin/env node
// Counts how many of the planted defects a review found. It reads a scorecard
// from `lad report --json` and compares its findings with
// fixtures/review-recall/planted.json.
//
// A planted defect counts as found when a finding names its file and the
// finding's title matches the defect's pattern. The match is approximate, so
// the output shows the finding behind each match for a person to confirm.
// A finding that matches no planted defect is listed too: it is either a real
// defect that nobody planted or a false finding.
//
// Usage: lad report --json --repo <fixture> | node scripts/score-review-fixture.mjs
//        node scripts/score-review-fixture.mjs <scorecard.json>

import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { planted } = JSON.parse(readFileSync(join(root, 'fixtures', 'review-recall', 'planted.json'), 'utf8'));
const card = JSON.parse(readFileSync(process.argv[2] ?? 0, 'utf8'));
const findings = card.findings ?? [];
const matched = new Set();
const lines = [];
let found = 0;

for (const defect of planted) {
    const pattern = new RegExp(defect.match, 'i');
    const hits = findings.filter((finding) => finding.location.includes(basename(defect.file)) && pattern.test(finding.title));

    for (const hit of hits) matched.add(hit);

    if (hits.length > 0) found += 1;

    lines.push(hits.length > 0
        ? `- found   ${defect.id} ${defect.summary}\n            by: ${hits[0].title} (${hits[0].location}; ${hits[0].fixed ? 'fixed' : 'open'})`
        : `- missed  ${defect.id} ${defect.summary}`);
}

const others = findings.filter((finding) => !matched.has(finding));

console.log(`Review recall: ${found} of ${planted.length} planted defects found.`);
console.log(lines.join('\n'));
console.log(`\nOther findings: ${others.length}. Check each one by hand: it is a real defect that nobody planted, or a false finding.`);

for (const finding of others) {
    console.log(`- ${finding.severity}, ${finding.likelihood ?? "likelihood not rated"}, ${finding.confidence}: ${finding.title} (${finding.location})`);
}
