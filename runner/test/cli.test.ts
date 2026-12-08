import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const reminders = fileURLToPath(new URL('../../fixtures/punchlists/examples/invoice-reminders.json', import.meta.url));

function lad(...args: string[]): { status: number | null; stdout: string; stderr: string } {
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args], { encoding: 'utf8' });

    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function writeTemporary(name: string, content: string): string {
    const path = join(mkdtempSync(join(tmpdir(), 'ladstack-cli-')), name);
    writeFileSync(path, content);

    return path;
}

describe('lad validate', () => {
    it('exits 0 for a punch list that is ready to run', () => {
        const result = lad('validate', reminders);

        assert.equal(result.status, 0);
        // The tasks of the fixture name no domains, so its domain warnings come between these lines.
        assert.match(result.stdout, /valid and ready\n(  warning .*\.domains: .*\n)*  branch feature\/invoice-reminders, after merge, 3 tasks, sha256 [0-9a-f]{64}\n$/);
    });

    it('exits 1 and lists the errors for an invalid punch list', () => {
        const result = lad('validate', writeTemporary('bad.json', '{"schemaVersion": 1}'));

        assert.equal(result.status, 1);
        assert.match(result.stdout, /invalid \(\d+ errors\)/);
        assert.match(result.stdout, /error   punch list: missing required field "goal"/);
    });

    it('exits 2 when an open question blocks a task', () => {
        const document = JSON.parse(readFileSync(reminders, 'utf8')) as Record<string, unknown>;
        document['openQuestions'] = [{ id: 'Q-9', question: 'Who sets the send dates?', blocks: ['send-reminders'] }];

        const result = lad('validate', writeTemporary('blocked.json', JSON.stringify(document)));

        assert.equal(result.status, 2);
        assert.match(result.stdout, /valid, but blocked\n  blocker openQuestions\[0\] \(Q-9\): blocks send-reminders until answered/);
    });

    it('prints a machine-readable report with --json', () => {
        const report = JSON.parse(lad('validate', reminders, '--json').stdout) as Record<string, unknown>;

        assert.equal(report['valid'], true);
        assert.equal(report['runnable'], true);
        assert.equal(report['branch'], 'feature/invoice-reminders');
        assert.deepEqual((report['findings'] as { where: string }[]).filter((finding) => !finding.where.endsWith('.domains')), []);
    });

    it('exits 1 for a usage error', () => {
        assert.equal(lad('validate').status, 1);
        assert.equal(lad('validate', reminders, '--force').status, 1);
        assert.equal(lad('frobnicate').status, 1);
    });
});

describe('lad show', () => {
    it('renders a valid punch list as Markdown', () => {
        const result = lad('show', reminders);

        assert.equal(result.status, 0);
        assert.ok(result.stdout.startsWith('# Invoice reminders\n'));
    });

    it('refuses to render an invalid punch list', () => {
        const result = lad('show', writeTemporary('bad.json', '[]'));

        assert.equal(result.status, 1);
        assert.match(result.stdout, /invalid/);
    });
});
