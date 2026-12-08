/**
 * Minimal zero-dependency Node `node:test` JUnit XML reporter that records exact runtime
 * `file` and `line` attributes on every `<testsuite>` and `<testcase>` directly from Node's
 * test runner event stream, enabling O(1) source-tag attribution without static JS analysis.
 *
 * Usage:
 *   node --test --test-reporter=./runner/src/node-junit-reporter.mjs --test-reporter-destination=junit.xml test/*.test.mjs
 */

function escapeXml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

function makeSuite(name, file, line) {
    return { name, file: file ?? '', line: typeof line === 'number' ? line : undefined, cases: [], children: [] };
}

function countSuite(suite) {
    let tests = suite.cases.length;
    let failures = suite.cases.filter((c) => c.status === 'failed').length;
    let errors = suite.cases.filter((c) => c.status === 'error').length;
    let skipped = suite.cases.filter((c) => c.status === 'skipped').length;

    for (const child of suite.children) {
        const sub = countSuite(child);

        tests += sub.tests;
        failures += sub.failures;
        errors += sub.errors;
        skipped += sub.skipped;
    }

    return { tests, failures, errors, skipped };
}

function renderSuite(suite, indent = '  ') {
    const counts = countSuite(suite);
    const attrs = [
        `name="${escapeXml(suite.name)}"`,
        `tests="${counts.tests}"`,
        `failures="${counts.failures}"`,
        `errors="${counts.errors}"`,
        `skipped="${counts.skipped}"`,
        ...(suite.file ? [`file="${escapeXml(suite.file)}"`] : []),
        ...(suite.line !== undefined ? [`line="${suite.line}"`] : []),
    ].join(' ');
    const lines = [`${indent}<testsuite ${attrs}>`];

    for (const child of suite.children) {
        lines.push(...renderSuite(child, `${indent}  `));
    }

    for (const tc of suite.cases) {
        const tcAttrs = [
            `name="${escapeXml(tc.name)}"`,
            `classname="${escapeXml(tc.classname)}"`,
            ...(tc.file ? [`file="${escapeXml(tc.file)}"`] : []),
            ...(tc.line !== undefined ? [`line="${tc.line}"`] : []),
        ].join(' ');

        if (tc.status === 'passed') {
            lines.push(`${indent}  <testcase ${tcAttrs}/>`);
        } else if (tc.status === 'skipped') {
            lines.push(`${indent}  <testcase ${tcAttrs}><skipped/></testcase>`);
        } else {
            const tag = tc.status === 'error' ? 'error' : 'failure';
            const fAttrs = [
                ...(tc.type ? [`type="${escapeXml(tc.type)}"`] : []),
                ...(tc.message ? [`message="${escapeXml(tc.message)}"`] : []),
            ].join(' ');

            lines.push(`${indent}  <testcase ${tcAttrs}><${tag}${fAttrs ? ` ${fAttrs}` : ''}>${escapeXml(tc.body)}</${tag}></testcase>`);
        }
    }

    lines.push(`${indent}</testsuite>`);

    return lines;
}

export default async function* ladJunitReporter(source) {
    const rootSuites = [];
    const stack = [];

    for await (const event of source) {
        const data = event.data ?? {};
        const nesting = typeof data.nesting === 'number' ? data.nesting : 0;

        if (event.type === 'test:start') {
            const node = {
                name: data.name ?? '',
                file: data.file ?? '',
                line: typeof data.line === 'number' ? data.line : undefined,
                nesting,
                hasChildren: false,
                suite: makeSuite(data.name ?? '', data.file ?? '', data.line),
            };

            while (stack.length > nesting) stack.pop();
            if (stack.length > 0) stack[stack.length - 1].hasChildren = true;
            stack.push(node);
        } else if (event.type === 'test:pass' || event.type === 'test:fail') {
            while (stack.length > nesting + 1) stack.pop();
            const current = stack.pop();

            if (!current) continue;

            if (current.hasChildren) {
                // If a parent test itself failed directly (e.g. an assertion failed after passing subtests,
                // or a hook/body error occurred rather than solely bubbling a child failure), emit a
                // failing `<testcase>` for the parent so its failure is never silently dropped (AU-12).
                if (event.type === 'test:fail') {
                    const rawErr = data.details?.error ?? null;
                    const failureType = rawErr?.failureType ?? '';
                    const childCounts = countSuite(current.suite);
                    const isPureSubtestBubble = failureType === 'subtestsFailed' && (childCounts.failures > 0 || childCounts.errors > 0);

                    if (!isPureSubtestBubble) {
                        const err = rawErr?.cause ?? rawErr;
                        const errName = err?.name ?? err?.code ?? '';
                        const errMsg = err?.message ?? '';
                        const errBody = err?.stack ?? (err ? String(err) : '');

                        current.suite.cases.push({
                            name: data.name ?? current.name,
                            classname: current.suite.name || data.file || current.file || 'test',
                            file: data.file ?? current.file ?? '',
                            line: typeof data.line === 'number' ? data.line : current.line,
                            status: 'failed',
                            type: errName,
                            message: errMsg,
                            body: errBody,
                        });
                    }
                }

                if (stack.length > 0) stack[stack.length - 1].suite.children.push(current.suite);
                else rootSuites.push(current.suite);
            } else {
                const isSkipped = Boolean(data.skip) || Boolean(data.todo);
                const err = data.details?.error?.cause ?? data.details?.error ?? null;
                const errName = err?.name ?? err?.code ?? '';
                const errMsg = err?.message ?? '';
                const errBody = err?.stack ?? (err ? String(err) : '');
                const status = isSkipped ? 'skipped' : event.type === 'test:pass' ? 'passed' : 'failed';
                const parentSuite = stack.length > 0 ? stack[stack.length - 1].suite : null;
                const tc = {
                    name: data.name ?? current.name,
                    classname: parentSuite?.name || data.file || current.file || 'test',
                    file: data.file ?? current.file ?? '',
                    line: typeof data.line === 'number' ? data.line : current.line,
                    status,
                    type: errName,
                    message: errMsg,
                    body: errBody,
                };

                if (parentSuite !== null) {
                    parentSuite.cases.push(tc);
                } else {
                    const fallback = makeSuite(tc.file || 'test', tc.file, undefined);

                    fallback.cases.push(tc);
                    rootSuites.push(fallback);
                }
            }
        }
    }

    const totals = rootSuites.reduce(
        (acc, suite) => {
            const sub = countSuite(suite);

            return {
                tests: acc.tests + sub.tests,
                failures: acc.failures + sub.failures,
                errors: acc.errors + sub.errors,
                skipped: acc.skipped + sub.skipped,
            };
        },
        { tests: 0, failures: 0, errors: 0, skipped: 0 },
    );
    const out = [
        '<?xml version="1.0" encoding="utf-8"?>',
        `<testsuites tests="${totals.tests}" failures="${totals.failures}" errors="${totals.errors}" skipped="${totals.skipped}">`,
        ...rootSuites.flatMap((suite) => renderSuite(suite, '  ')),
        '</testsuites>',
        '',
    ];

    yield out.join('\n');
}
