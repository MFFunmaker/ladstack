import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { claudeFeed } from '../src/drivers/claude.ts';
import type { FeedEvent } from '../src/drivers/driver.ts';

/** A real Claude Code 2.1.328 session in which the agent started three subagents (paths and account records removed, IDs and signatures changed). */
const records = readFileSync(new URL('../../fixtures/runner/claude-subagents.jsonl', import.meta.url), 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);

function feedOf(lines: Record<string, unknown>[]): FeedEvent[] {
    const events: FeedEvent[] = [];
    const read = claudeFeed((event) => events.push(event));

    for (const record of lines) read(record);

    return events;
}

describe('the feed of a Claude Code session with subagents', () => {
    const events = feedOf(records);
    const starts = events.filter((event) => event.kind === 'subagent' && event.state === 'started');
    const ends = events.filter((event) => event.kind === 'subagent' && event.state !== 'started');

    it('gives each subagent one start, with its description and type, in the main agent\'s rows', () => {
        assert.deepEqual(starts.map((event) => event.kind === 'subagent' && [event.label, event.agentType, event.agent]), [
            ['List directory files', 'general-purpose', undefined],
            ['Read hello.txt contents', 'general-purpose', undefined],
            ['Count lines in notes.md', 'general-purpose', undefined],
        ]);
    });

    it('ends each subagent once, when its notification comes, and not when its launch is confirmed', () => {
        assert.deepEqual(ends.map((event) => event.kind === 'subagent' && [event.label, event.state]), [
            ['List directory files', 'completed'],
            ['Read hello.txt contents', 'completed'],
            ['Count lines in notes.md', 'completed'],
        ]);
    });

    it('tags each subagent\'s own actions with the id of the call that started it', () => {
        const idOf = (label: string): string => {
            const start = starts.find((event) => event.kind === 'subagent' && event.label === label);

            return start?.kind === 'subagent' ? start.id : '';
        };
        const of = (label: string): string[] => events.filter((event) => event.agent === idOf(label)).map((event) => event.kind);

        assert.deepEqual(of('List directory files'), ['command', 'message']);
        assert.deepEqual(of('Read hello.txt contents'), ['read', 'message']);
        assert.deepEqual(of('Count lines in notes.md'), ['command', 'message']);
        assert.ok(events.some((event) => event.kind === 'command' && event.agent !== undefined && event.command === 'wc -l notes.md'));
    });

    it('keeps the main agent\'s own messages untagged', () => {
        const main = events.filter((event) => event.kind === 'message' && event.agent === undefined).map((event) => event.kind === 'message' && event.text);

        assert.equal(main.at(-1), 'done');
    });

    it('ends a foreground subagent when its call returns, and marks a failed one', () => {
        const foreground = feedOf([
            { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 'toolu_a', name: 'Task', input: { description: 'Check the tests', subagent_type: 'Explore' } }] } },
            { type: 'assistant', parent_tool_use_id: 'toolu_a', message: { content: [{ type: 'tool_use', id: 'toolu_b', name: 'Bash', input: { command: 'npm test' } }] } },
            { type: 'user', parent_tool_use_id: 'toolu_a', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_b', content: 'ok' }] } },
            { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_a', is_error: true, content: 'failed' }] } },
        ]);

        assert.deepEqual(foreground.map((event) => [event.kind, event.agent ?? null, event.kind === 'subagent' ? event.state : null]), [
            ['subagent', null, 'started'],
            ['command', 'toolu_a', null],
            ['subagent', null, 'failed'],
        ]);
    });
});
