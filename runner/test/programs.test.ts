import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { codexCommand } from '../src/drivers/codex.ts';
import type { TurnRequest } from '../src/drivers/driver.ts';
import { findProgram, programPath } from '../src/exec.ts';
import { findProfile } from '../src/profiles.ts';

/** A directory with an executable named name, and a plain file named plain that is not executable. */
function binDirectory(name: string): string {
    const directory = mkdtempSync(join(tmpdir(), 'lad-bin-'));

    writeFileSync(join(directory, name), '#!/bin/sh\necho 1\n');
    chmodSync(join(directory, name), 0o755);
    writeFileSync(join(directory, 'plain'), 'text\n');
    mkdirSync(join(directory, 'folder'));

    return directory;
}

describe('the full path of a program', () => {
    it('is found on PATH the way a shell finds it, in PATH order', () => {
        const first = binDirectory('agent');
        const second = binDirectory('agent');

        assert.equal(findProgram('agent', `${first}:${second}`), join(first, 'agent'));
        assert.equal(findProgram('agent', `/nowhere:${second}`), join(second, 'agent'));
    });

    it('is null for a missing program, a file that is not executable, or a directory', () => {
        const directory = binDirectory('agent');

        assert.equal(findProgram('missing', directory), null);
        assert.equal(findProgram('plain', directory), null);
        assert.equal(findProgram('folder', directory), null);
        assert.equal(findProgram('agent', ''), null);
    });

    it('checks a name with a slash as it is', () => {
        const directory = binDirectory('agent');

        assert.equal(findProgram(join(directory, 'agent'), ''), join(directory, 'agent'));
        assert.equal(findProgram(join(directory, 'plain'), ''), null);
    });

    // A resumed turn once failed with "Failed to find executable claude": its process had a shorter PATH.
    it('comes from the run state, so a process whose PATH lacks the program still starts it', () => {
        const directory = binDirectory('claude');

        assert.equal(programPath('claude', { claude: join(directory, 'claude') }, '/usr/bin'), join(directory, 'claude'));
    });

    it('is found on PATH again when the stored path is gone', () => {
        const directory = binDirectory('claude');

        assert.equal(programPath('claude', { claude: '/gone/claude' }, directory), join(directory, 'claude'));
        assert.equal(programPath('claude', {}, directory), join(directory, 'claude'));
        assert.equal(programPath('claude', { claude: '/gone/claude' }, '/nowhere'), null);
    });

    it('starts the runtime in the driver command', () => {
        const request: TurnRequest = {
            program: '/home/me/.local/bin/codex', cwd: '/repo', message: '', sessionId: null, profile: findProfile('openai-gpt-6-astra')!, effort: 'xhigh',
            subagentModel: null, subagentEffort: null, schema: {}, readDirectories: [], writableDirectories: [], caps: { memoryMax: '24G', cpuQuota: '1600%' },
            feed: () => {}, transcript: () => {},
        };

        assert.equal(codexCommand(request, '/tmp/result.schema.json')[0], '/home/me/.local/bin/codex');
        assert.equal(codexCommand({ ...request, program: undefined }, '/tmp/result.schema.json')[0], 'codex');
    });
});
