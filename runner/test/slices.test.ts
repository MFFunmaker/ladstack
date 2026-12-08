import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
    MAX_SLICE_CALLERS,
    MAX_SLICE_ITEMS,
    MAX_SLICE_OUTPUT_BYTES,
    isRegularWithinRoot,
    sliceGenericProject,
    slicePhpProject,
} from '../src/slices.ts';

describe('Wave 2 zero-daemon PHP/Laravel and generic context slicer (PL-2 R-4)', () => {
    it('indexes PSR-4 PHP classes, qualified routes without cross-class bleed, anonymous-class isolation, Livewire registrations, path-proximity tests, and never executes vendor/autoload.php [pl-2:R-4]', () => {
        const dir = mkdtempSync(join(tmpdir(), 'lad-pl2-php-slice-'));
        const outsideDir = mkdtempSync(join(tmpdir(), 'lad-pl2-php-outside-'));

        try {
            mkdirSync(join(dir, 'app/Controllers'), { recursive: true });
            mkdirSync(join(dir, 'app/Livewire'), { recursive: true });
            mkdirSync(join(dir, 'app/Billing'), { recursive: true });
            mkdirSync(join(dir, 'routes'), { recursive: true });
            mkdirSync(join(dir, 'resources/views'), { recursive: true });
            mkdirSync(join(dir, 'tests/Feature'), { recursive: true });
            mkdirSync(join(dir, 'tests/Unit/Billing'), { recursive: true });
            mkdirSync(join(dir, 'tests/Unit/Admin'), { recursive: true });
            mkdirSync(join(dir, 'vendor'), { recursive: true });

            // Poisoned vendor/autoload.php: MUST NEVER be executed by the slicer!
            writeFileSync(join(dir, 'vendor/autoload.php'), `<?php
fwrite(STDERR, "UNTRUSTED AUTOLOADER EXECUTED!\\n");
exit(99);
`);

            // External file referenced via symlinked parent dir: MUST be rejected in trackedFiles!
            writeFileSync(join(outsideDir, 'Secret.php'), '<?php\nfunction leakedSecret() { return 1; }\n');
            symlinkSync(outsideDir, join(dir, 'escaped'));

            writeFileSync(join(dir, 'composer.json'), JSON.stringify({
                autoload: { 'psr-4': { 'App\\': ['app/'] } },
                'autoload-dev': { 'psr-4': { 'Tests\\': 'tests/' } },
            }, null, 2));

            writeFileSync(join(dir, 'app/Controllers/Alpha.php'), `<?php
namespace App\\Controllers;

class Alpha
{
    public function pick(int $id): bool
    {
        $helper = new class {
            public function pick(int $x): bool
            {
                return $x > 99;
            }
        };
        return $id > 0 && $helper->pick($id);
    }
}
`);

            writeFileSync(join(dir, 'app/Controllers/Beta.php'), `<?php
namespace App\\Controllers;

class Beta
{
    public function pick(int $id): bool
    {
        return $id > 10;
    }
}
`);

            writeFileSync(join(dir, 'app/Livewire/InvoicePanel.php'), `<?php
namespace App\\Livewire;

class InvoicePanel
{
    public function render(): string
    {
        return 'panel';
    }
}
`);

            writeFileSync(join(dir, 'app/Billing/Ledger.php'), `<?php
namespace App\\Billing;

class Ledger
{
    public function balance(): int
    {
        return 42;
    }
}
`);

            writeFileSync(join(dir, 'routes/web.php'), `<?php
use App\\Controllers\\Alpha;
use App\\Livewire\\InvoicePanel;
Route::post('/alpha/pick', [Alpha::class, 'pick']);
Livewire::component('invoice-panel', InvoicePanel::class);
`);

            writeFileSync(join(dir, 'resources/views/panel.blade.php'), `<div>
    <livewire:invoice-panel />
    <button wire:click="pick">Pick</button>
    <button wire:click="{{ $dynamicAction }}">Dynamic</button>
    <x-dynamic-component :component="$panelName" />
</div>
`);

            writeFileSync(join(dir, 'tests/Feature/AlphaTest.php'), `<?php
// CASE-ALPHA-1
function test_alpha_pick() {
    $svc = new Alpha();
    return $svc->pick(1);
}
`);
            // Both tests reference `balance`, but Billing/A_OtherTest has directory proximity to app/Billing/Ledger.php
            writeFileSync(join(dir, 'tests/Unit/Admin/A_FirstLexicalTest.php'), `<?php
function test_admin_balance() { return balance(); }
`);
            writeFileSync(join(dir, 'tests/Unit/Billing/Z_CloseDirTest.php'), `<?php
function test_billing_balance() { return balance(); }
`);

            // 1. Bare method query `pick`: hits ONLY Alpha::pick and Beta::pick (NOT the anonymous class's `pick`!)
            const bare = slicePhpProject({
                root: dir,
                query: 'pick',
                registeredCases: ['CASE-ALPHA-1'],
            });

            assert.equal(bare.items.length, 2, 'must return only Alpha::pick and Beta::pick (ignoring anonymous class method)');
            assert.ok(bare.items.every((item) => item.resolution === 'possible'));
            assert.ok(bare.unresolved.some((u) => u.symbol === 'pick' && /ambiguous/i.test(u.reason)));
            assert.ok(bare.unresolved.some((u) => u.path === 'resources/views/panel.blade.php' && /dynamic Blade/i.test(u.reason)));
            assert.ok(Buffer.byteLength(JSON.stringify(bare), 'utf8') <= MAX_SLICE_OUTPUT_BYTES);

            // 2. Qualified route MUST attach ONLY to Alpha::pick, NEVER to Beta::pick!
            const alphaItem = bare.items.find((i) => i.qualifiedSymbol === 'App\\Controllers\\Alpha::pick')!;
            const betaItem = bare.items.find((i) => i.qualifiedSymbol === 'App\\Controllers\\Beta::pick')!;

            assert.ok(alphaItem.callers.some((c) => c.path === 'routes/web.php'), 'Alpha::pick must include Route caller');
            assert.equal(betaItem.callers.some((c) => c.path === 'routes/web.php'), false, 'Beta::pick must NOT receive Alpha route caller');
            assert.ok(alphaItem.callers.some((c) => c.path === 'resources/views/panel.blade.php'));
            assert.equal(alphaItem.nearestTest?.path, 'tests/Feature/AlphaTest.php');

            // Verify exact half-open byte span slices cleanly to the method text.
            const alphaBuf = readFileSync(join(dir, alphaItem.path));
            const slicedText = alphaBuf.subarray(alphaItem.byteSpan[0], alphaItem.byteSpan[1]).toString('utf8');

            assert.match(slicedText, /^function pick\(int \$id\): bool[\s\S]*\}$/);

            // 3. Livewire::component registration + <livewire:invoice-panel /> Blade ref attach to InvoicePanel!
            const lwSlice = slicePhpProject({
                root: dir,
                query: 'App\\Livewire\\InvoicePanel',
            });

            assert.equal(lwSlice.items.length, 1);
            assert.equal(lwSlice.items[0]!.resolution, 'resolved');
            assert.ok(lwSlice.items[0]!.callers.some((c) => c.path === 'routes/web.php' && c.qualifiedSymbol === 'livewire:invoice-panel'));
            assert.ok(lwSlice.items[0]!.callers.some((c) => c.path === 'resources/views/panel.blade.php' && c.qualifiedSymbol === 'livewire-view:invoice-panel'));

            // 4. Nearest test path proximity beats earlier lexical path in a different directory!
            const ledgerSlice = slicePhpProject({
                root: dir,
                query: 'App\\Billing\\Ledger::balance',
            });

            assert.equal(ledgerSlice.items.length, 1);
            assert.equal(ledgerSlice.items[0]!.nearestTest?.path, 'tests/Unit/Billing/Z_CloseDirTest.php');

            // 5. Symlinked parent directory in trackedFiles is REJECTED!
            assert.equal(isRegularWithinRoot(dir, 'escaped/Secret.php'), false);
            const escapedSlice = slicePhpProject({
                root: dir,
                query: 'leakedSecret',
                trackedFiles: ['escaped/Secret.php', 'app/Controllers/Alpha.php'],
            });

            assert.equal(escapedSlice.items.length, 0, 'symlinked parent segment must never be indexed');

            // 6. Fail-closed refusal when bwrap isolation is unavailable!
            assert.throws(
                () => slicePhpProject({
                    root: dir,
                    query: 'pick',
                    checkIsolationAvailable: () => false,
                }),
                /bwrap|refusing bare host/i,
            );
        } finally {
            rmSync(dir, { recursive: true, force: true });
            rmSync(outsideDir, { recursive: true, force: true });
        }
    });

    it('enforces <= 64 KiB serialized JSON cap strictly even with oversized dynamic Blade entries [pl-2:R-4]', () => {
        const dir = mkdtempSync(join(tmpdir(), 'lad-pl2-php-cap-'));

        try {
            mkdirSync(join(dir, 'resources/views'), { recursive: true });
            const lines: string[] = [];

            for (let i = 0; i < 600; i += 1) {
                lines.push(`<x-dynamic-component :component="$dynComp_${i}_${'x'.repeat(120)}" />`);
            }
            writeFileSync(join(dir, 'resources/views/huge.blade.php'), lines.join('\n'));

            const res = slicePhpProject({ root: dir, query: 'missingSym' });
            const serializedBytes = Buffer.byteLength(JSON.stringify(res), 'utf8');

            assert.ok(serializedBytes <= MAX_SLICE_OUTPUT_BYTES, `envelope bytes (${serializedBytes}) must be <= ${MAX_SLICE_OUTPUT_BYTES}`);
            assert.equal(res.truncated, true);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('slices generic TypeScript projects with <=8 items, <=8 callers + truncated=true, symlink rejection, and <=64 KiB cap [pl-2:R-4]', () => {
        const dir = mkdtempSync(join(tmpdir(), 'lad-pl2-generic-slice-'));
        const outsideDir = mkdtempSync(join(tmpdir(), 'lad-pl2-generic-outside-'));

        try {
            mkdirSync(join(dir, 'src'), { recursive: true });
            mkdirSync(join(dir, 'test'), { recursive: true });

            writeFileSync(join(outsideDir, 'leak.ts'), 'export function compute() { return 0; }\n');
            symlinkSync(outsideDir, join(dir, 'linked'));

            // Single declaration with 9 distinct callers -> MUST cap callers at 8 AND set truncated=true!
            writeFileSync(join(dir, 'src/target.ts'), 'export function singleTarget(x: number) { return x + 1; }\n');
            for (let i = 0; i < 9; i += 1) {
                writeFileSync(join(dir, `src/caller${i}.ts`), `singleTarget(${i});\n`);
            }

            const callerCapped = sliceGenericProject({
                root: dir,
                query: 'singleTarget',
                trackedFiles: ['src/target.ts', ...Array.from({ length: 9 }, (_, i) => `src/caller${i}.ts`), 'linked/leak.ts'],
            });

            assert.equal(callerCapped.items.length, 1);
            assert.equal(callerCapped.items[0]!.callers.length, MAX_SLICE_CALLERS);
            assert.equal(callerCapped.truncated, true, 'must set truncated=true when callers exceed MAX_SLICE_CALLERS');

            // 10 same-named declarations -> capped at 8 + ambiguous possible
            for (let i = 0; i < 10; i += 1) {
                writeFileSync(join(dir, `src/f${i}.ts`), `export function compute(x: number) { return x + ${i}; }\n`);
            }
            writeFileSync(join(dir, 'test/compute.test.ts'), '// CASE-TS-1\ncompute(1);\n');

            const res = sliceGenericProject({
                root: dir,
                query: 'compute',
                registeredCases: ['CASE-TS-1'],
            });

            assert.equal(res.items.length, MAX_SLICE_ITEMS, 'must enforce <= 8 item cap');
            assert.equal(res.truncated, true);
            assert.ok(res.items.every((i) => i.resolution === 'possible'));
            assert.equal(res.items[0]!.nearestTest?.path, 'test/compute.test.ts');
            assert.ok(res.unresolved.some((u) => u.symbol === 'compute' && /ambiguous/i.test(u.reason)));
            assert.ok(Buffer.byteLength(JSON.stringify(res), 'utf8') <= MAX_SLICE_OUTPUT_BYTES);
        } finally {
            rmSync(dir, { recursive: true, force: true });
            rmSync(outsideDir, { recursive: true, force: true });
        }
    });
});
