import { existsSync, statSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import * as acorn from 'acorn';

export type RunnerKind = 'suite' | 'test' | 'namespace' | 'test-namespace';

export interface SourceFileEntry {
    relPath: string;
    absPath: string;
    lines: string[];
}

export interface EnclosingSuiteScope {
    sf: SourceFileEntry;
    titleArg: string;
    lineIdx: number;
    explicitSuite: boolean;
    bindings?: Map<string, string[]>;
}

export interface CallDeclRecord {
    kind: 'suite' | 'test';
    callPos: number;
    lineIdx: number;
    titleEndLineIdx: number;
    titleArg: string;
    inlineBody: { bodyStart: number; bodyEnd: number } | null;
    candidateCallbackRefs: string[];
    hasCallbackArg: boolean;
}

export interface NamedFnDef {
    name: string;
    declPos: number;
    declLineIdx: number;
    bodyStart: number;
    bodyEnd: number;
    params?: string[];
}

export interface FnAliasDef {
    name: string;
    target: string;
    declPos: number;
    declLineIdx: number;
}

export interface HelperCallArg {
    text: string;
    inlineBody: { bodyStart: number; bodyEnd: number } | null;
    callbackRef: string | null;
}

export interface HelperCallRecord {
    name: string;
    callPos: number;
    callLineIdx: number;
    titleEndLineIdx: number;
    args: HelperCallArg[];
}

export interface ImportBinding {
    targetAbs: string;
    exportedName: string;
    importLineIdx: number;
    singleBinding: boolean;
}

export interface ModuleSurface {
    sf: SourceFileEntry;
    isPhp: boolean;
    sourceText: string;
    sourceLen: number;
    lineStarts: number[];
    baseBindings: Map<string, string[]>;
    suiteSpans: (EnclosingSuiteScope & { bodyStart: number; bodyEnd: number })[];
    loopSpans: { name: string; items: string[]; bodyStart: number; bodyEnd: number }[];
    callDecls: CallDeclRecord[];
    namedFns: Map<string, NamedFnDef[]>;
    fnAliases: Map<string, FnAliasDef[]>;
    helperCalls: HelperCallRecord[];
    hasExplicitSuites: boolean;
    importBindings: Map<string, ImportBinding>;
    importedTargets: Set<string>;
    reExports: Map<string, { targetAbs: string; sourceName: string }>;
    starReExports: string[];
    localExportAliases: Map<string, string>;
    suiteCallNames: Set<string>;
    testCallNames: Set<string>;
    testRunnerNamespaces: Set<string>;
    exportedRunnerKinds: Map<string, RunnerKind>;
    starRunnerReExport: boolean;
    allNamedFnBodies: { bodyStart: number; bodyEnd: number }[];
    allScopeRegions: { bodyStart: number; bodyEnd: number }[];
    offsetToLine: (pos: number) => number;
}

const TEST_RUNNER_SPECIFIERS = new Set(['node:test', 'vitest', '@jest/globals', 'bun:test', 'mocha']);
const CALL_MODIFIER_RE = /(?:\.(?:only|skip|todo|concurrent|sequential|fails|skipIf|runIf))+$/;

function runnerKindForExport(exportedName: string): RunnerKind | null {
    if (exportedName === '*') return 'namespace';
    if (exportedName === 'describe' || exportedName === 'suite' || exportedName === 'context') return 'suite';
    if (exportedName === 'test' || exportedName === 'default') return 'test-namespace';
    if (exportedName === 'it') return 'test';

    return null;
}

type AnyNode = acorn.AnyNode & Record<string, unknown>;

function unwrapExpr(node: AnyNode | null | undefined): AnyNode | null {
    let cur = node ?? null;

    while (cur !== null) {
        if (cur.type === 'ParenthesizedExpression' && cur['expression']) {
            cur = cur['expression'] as AnyNode;
            continue;
        }

        if (cur.type === 'ChainExpression' && cur['expression']) {
            cur = cur['expression'] as AnyNode;
            continue;
        }

        break;
    }

    return cur;
}

function getStringLiteralValue(node: AnyNode | null | undefined): string | null {
    const n = unwrapExpr(node);

    if (n === null) return null;
    if (n.type === 'Literal' && typeof n['value'] === 'string') return n['value'];

    if (n.type === 'TemplateLiteral') {
        const exprs = n['expressions'] as AnyNode[];
        const quasis = n['quasis'] as { value: { cooked: string | null; raw: string } }[];

        if (exprs.length === 0 && quasis.length === 1) {
            return quasis[0]!.value.cooked ?? quasis[0]!.value.raw;
        }
    }

    return null;
}

function getMemberChain(node: AnyNode | null | undefined): string | null {
    const n = unwrapExpr(node);

    if (n === null) return null;
    if (n.type === 'Identifier') return n['name'] as string;

    if (n.type === 'MemberExpression') {
        const obj = getMemberChain(n['object'] as AnyNode);

        if (obj === null) return null;

        if (!n['computed']) {
            const prop = n['property'] as AnyNode;

            return prop.type === 'Identifier' ? `${obj}.${prop['name'] as string}` : null;
        }

        const key = getStringLiteralValue(n['property'] as AnyNode);

        return key !== null && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `${obj}.${key}` : null;
    }

    return null;
}

function extractRequireOrImportSpec(node: AnyNode | null | undefined): { spec: string; prop: string } | null {
    const n = unwrapExpr(node);

    if (n === null) return null;

    // `require('spec').prop` or `(await import('spec')).prop`
    if (n.type === 'MemberExpression') {
        const inner = extractRequireOrImportSpec(n['object'] as AnyNode);

        if (inner === null || inner.prop !== '*') return null;

        let propName: string | null = null;

        if (!n['computed']) {
            const prop = n['property'] as AnyNode;

            if (prop.type === 'Identifier') propName = prop['name'] as string;
        } else {
            propName = getStringLiteralValue(n['property'] as AnyNode);
        }

        return propName !== null ? { spec: inner.spec, prop: propName } : null;
    }

    if (n.type === 'AwaitExpression') {
        return extractRequireOrImportSpec(n['argument'] as AnyNode);
    }

    if (n.type === 'ImportExpression') {
        const spec = getStringLiteralValue(n['source'] as AnyNode);

        return spec !== null ? { spec, prop: '*' } : null;
    }

    if (n.type === 'CallExpression') {
        const callee = unwrapExpr(n['callee'] as AnyNode);
        const args = n['arguments'] as AnyNode[];

        if (callee?.type === 'Identifier' && callee['name'] === 'require' && args.length >= 1) {
            const spec = getStringLiteralValue(args[0]);

            return spec !== null ? { spec, prop: '*' } : null;
        }
    }

    return null;
}

function extractFunctionBody(node: AnyNode | null | undefined): { bodyStart: number; bodyEnd: number; params: string[] } | null {
    let n = unwrapExpr(node);

    if (n === null) return null;

    // Unwrap `((...) => { ... }).bind(...)`.
    if (n.type === 'CallExpression') {
        const callee = unwrapExpr(n['callee'] as AnyNode);

        if (callee?.type === 'MemberExpression' && !callee['computed'] && (callee['property'] as AnyNode)?.['name'] === 'bind') {
            n = unwrapExpr(callee['object'] as AnyNode);
        }
    }

    if (n === null || (n.type !== 'FunctionExpression' && n.type !== 'ArrowFunctionExpression' && n.type !== 'FunctionDeclaration')) {
        return null;
    }

    const params = ((n['params'] as AnyNode[]) ?? []).map((p) => {
        if (p.type === 'Identifier') return p['name'] as string;
        if (p.type === 'AssignmentPattern' && (p['left'] as AnyNode)?.type === 'Identifier') return (p['left'] as AnyNode)['name'] as string;
        if (p.type === 'RestElement' && (p['argument'] as AnyNode)?.type === 'Identifier') return (p['argument'] as AnyNode)['name'] as string;

        return '';
    });

    let body = n['body'] as AnyNode;

    // Unwrap factory arrow functions returning a callback: `(x) => () => { ... }`.
    if (n.type === 'ArrowFunctionExpression' && body.type !== 'BlockStatement') {
        const unwrappedBody = unwrapExpr(body);

        if (unwrappedBody !== null && (unwrappedBody.type === 'ArrowFunctionExpression' || unwrappedBody.type === 'FunctionExpression')) {
            body = unwrappedBody['body'] as AnyNode;
        }
    }

    const bodyStart = body.start;
    const bodyEnd = body.type === 'BlockStatement' ? body.end - 1 : body.end;

    return { bodyStart, bodyEnd, params };
}

function extractCallbackRefFromExpr(node: AnyNode | null | undefined): string | null {
    const n = unwrapExpr(node);

    if (n === null) return null;

    const chain = getMemberChain(n);

    if (chain !== null) {
        if (['true', 'false', 'null', 'undefined', 'describe', 'suite', 'context', 'it', 'test'].includes(chain)) {
            return null;
        }

        return chain;
    }

    if (n.type === 'CallExpression') {
        const callee = unwrapExpr(n['callee'] as AnyNode);
        const args = (n['arguments'] as AnyNode[]) ?? [];
        const calleeChain = getMemberChain(callee);

        if (calleeChain !== null) {
            if (calleeChain.endsWith('.bind')) {
                return extractCallbackRefFromExpr((callee as AnyNode)['object'] as AnyNode);
            }

            if (calleeChain === 'Object.freeze' || calleeChain === 'Object.seal' || calleeChain === 'Object.create') {
                return args.length >= 1 ? extractCallbackRefFromExpr(args[0]) : null;
            }

            if (calleeChain === 'Object.assign') {
                for (let k = args.length - 1; k >= 0; k -= 1) {
                    const arg = unwrapExpr(args[k]);

                    if (arg !== null && !(arg.type === 'ObjectExpression' && ((arg['properties'] as AnyNode[]) ?? []).length === 0)) {
                        return extractCallbackRefFromExpr(arg);
                    }
                }

                return null;
            }

            if (!['describe', 'suite', 'context', 'it', 'test'].includes(calleeChain)) {
                return calleeChain;
            }
        }
    }

    return null;
}

function extractStringArray(node: AnyNode | null | undefined): string[] | null {
    const n = unwrapExpr(node);

    if (n === null || n.type !== 'ArrayExpression') return null;

    const items: string[] = [];

    for (const el of (n['elements'] as (AnyNode | null)[]) ?? []) {
        const val = getStringLiteralValue(el);

        if (val === null) return null;
        items.push(val);
    }

    return items.length > 0 ? items : null;
}

function normalizePath(file: string): string {
    return file.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

function resolveRelativeModule(repoRoot: string, fromAbsPath: string, specifier: string): string | null {
    if (!specifier.startsWith('./') && !specifier.startsWith('../')) return null;

    const repoRootResolved = resolve(repoRoot);
    const repoRootPrefix = repoRootResolved.endsWith(sep) ? repoRootResolved : `${repoRootResolved}${sep}`;
    const base = resolve(dirname(fromAbsPath), specifier);
    const candidates = [
        base,
        `${base}.mjs`,
        `${base}.cjs`,
        `${base}.js`,
        `${base}.ts`,
        `${base}.mts`,
        `${base}.cts`,
        join(base, 'index.mjs'),
        join(base, 'index.cjs'),
        join(base, 'index.js'),
        join(base, 'index.ts'),
        join(base, 'index.mts'),
    ];

    for (const candidate of candidates) {
        const resolvedCandidate = resolve(candidate);

        if (resolvedCandidate !== repoRootResolved && !resolvedCandidate.startsWith(repoRootPrefix)) continue;

        try {
            if (existsSync(resolvedCandidate) && statSync(resolvedCandidate).isFile()) {
                return normalizePath(resolvedCandidate);
            }
        } catch {
            // Skip inaccessible candidate.
        }
    }

    return null;
}

function parsePhpSurface(sf: SourceFileEntry, sourceText: string, lineStarts: number[], offsetToLine: (pos: number) => number): ModuleSurface {
    const suiteSpans: (EnclosingSuiteScope & { bodyStart: number; bodyEnd: number })[] = [];
    const loopSpans: { name: string; items: string[]; bodyStart: number; bodyEnd: number }[] = [];
    const baseBindings = new Map<string, string[]>();
    const singleCounts = new Map<string, number>();
    const singleValues = new Map<string, string>();
    let hasExplicitSuites = false;

    for (const line of sf.lines) {
        const strAssign = /(\$[A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")/.exec(line);

        if (strAssign !== null) {
            const name = strAssign[1]!;

            singleCounts.set(name, (singleCounts.get(name) ?? 0) + 1);
            singleValues.set(name, strAssign[2] ?? strAssign[3] ?? '');
        }
    }

    for (const [name, count] of singleCounts) {
        if (count === 1) baseBindings.set(name, [singleValues.get(name)!]);
    }

    const findCloseBrace = (openPos: number): number => {
        let depth = 0;

        for (let i = openPos; i < sourceText.length; i += 1) {
            if (sourceText[i] === '{') depth += 1;
            else if (sourceText[i] === '}') {
                depth -= 1;
                if (depth === 0) return i;
            }
        }

        return -1;
    };

    for (const match of sourceText.matchAll(/(?:^|\n)[ \t]*(?:(?:final|abstract)\s+)?class\s+([A-Za-z_][A-Za-z0-9_]*)\b[^{;]*\{/g)) {
        const openBrace = match.index! + match[0].length - 1;
        const closeBrace = findCloseBrace(openBrace);

        if (closeBrace !== -1) {
            hasExplicitSuites = true;
            suiteSpans.push({
                sf,
                titleArg: JSON.stringify(match[1]!),
                lineIdx: offsetToLine(match.index! + (match[0].startsWith('\n') ? 1 : 0)),
                explicitSuite: true,
                bodyStart: openBrace,
                bodyEnd: closeBrace,
            });
        }
    }

    for (const match of sourceText.matchAll(/foreach\s*\(\s*\[([^\]]+)\]\s+as\s+(\$[A-Za-z_][A-Za-z0-9_]*)\s*\)\s*\{/g)) {
        const items: string[] = [];

        for (const lit of match[1]!.matchAll(/(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")/g)) {
            items.push(lit[1] ?? lit[2] ?? '');
        }

        const openBrace = match.index! + match[0].length - 1;
        const closeBrace = findCloseBrace(openBrace);

        if (items.length > 0 && closeBrace !== -1) {
            loopSpans.push({ name: match[2]!, items, bodyStart: openBrace, bodyEnd: closeBrace });
        }
    }

    return {
        sf,
        isPhp: true,
        sourceText,
        sourceLen: sourceText.length,
        lineStarts,
        baseBindings,
        suiteSpans,
        loopSpans,
        callDecls: [],
        namedFns: new Map(),
        fnAliases: new Map(),
        helperCalls: [],
        hasExplicitSuites,
        importBindings: new Map(),
        importedTargets: new Set(),
        reExports: new Map(),
        starReExports: [],
        localExportAliases: new Map(),
        suiteCallNames: new Set(['describe', 'test.describe', 'suite', 'context']),
        testCallNames: new Set(['it', 'test']),
        testRunnerNamespaces: new Set(),
        exportedRunnerKinds: new Map(),
        starRunnerReExport: false,
        allNamedFnBodies: [],
        allScopeRegions: [],
        offsetToLine,
    };
}

/**
 * Parses a JS/TS/PHP test or helper module into a `ModuleSurface` using Acorn (plus Node 24's
 * `stripTypeScriptTypes` for `.ts`/`.mts`/`.cts`, preserving 1:1 byte offsets and line numbers).
 * Replaces ~2,370 lines of hand-rolled lexical scanning with real ESTree AST traversal (AU-12).
 */
export function parseModuleSurfaceWithAst(sf: SourceFileEntry, repoRoot: string): ModuleSurface {
    const sourceText = sf.lines.join('\n');
    const sourceLen = sourceText.length;
    const lineStarts: number[] = [];

    {
        let offset = 0;

        for (const line of sf.lines) {
            lineStarts.push(offset);
            offset += line.length + 1;
        }
    }

    const offsetToLine = (pos: number): number => {
        let lo = 0;
        let hi = lineStarts.length - 1;

        while (lo <= hi) {
            const mid = (lo + hi) >> 1;

            if (lineStarts[mid]! <= pos) lo = mid + 1;
            else hi = mid - 1;
        }

        return Math.max(0, hi);
    };

    if (sf.relPath.endsWith('.php')) {
        return parsePhpSurface(sf, sourceText, lineStarts, offsetToLine);
    }

    let parseText = sourceText;

    if (/\.[cm]?tsx?$/i.test(sf.relPath)) {
        try {
            parseText = stripTypeScriptTypes(sourceText, { mode: 'strip' });
        } catch {
            parseText = sourceText;
        }
    }

    let program: acorn.Program | null = null;

    for (const sourceType of ['module', 'script'] as const) {
        try {
            program = acorn.parse(parseText, {
                ecmaVersion: 'latest',
                sourceType,
                allowImportExportEverywhere: true,
                allowReturnOutsideFunction: true,
                allowAwaitOutsideFunction: true,
                allowSuperOutsideMethod: true,
                locations: true,
            });
            break;
        } catch {
            // Try fallback sourceType.
        }
    }

    const singleCounts = new Map<string, number>();
    const singleValues = new Map<string, string>();
    const arrayValues = new Map<string, string[]>();
    const baseBindings = new Map<string, string[]>();
    const suiteSpans: (EnclosingSuiteScope & { bodyStart: number; bodyEnd: number })[] = [];
    const loopSpans: { name: string; items: string[]; bodyStart: number; bodyEnd: number }[] = [];
    const callDecls: CallDeclRecord[] = [];
    const namedFns = new Map<string, NamedFnDef[]>();
    const fnAliases = new Map<string, FnAliasDef[]>();
    const helperCalls: HelperCallRecord[] = [];
    const importBindings = new Map<string, ImportBinding>();
    const importedTargets = new Set<string>();
    const reExports = new Map<string, { targetAbs: string; sourceName: string }>();
    const starReExports: string[] = [];
    const localExportAliases = new Map<string, string>();
    const suiteCallNames = new Set<string>(['describe', 'test.describe', 'suite', 'context']);
    const testCallNames = new Set<string>(['it', 'test']);
    const testRunnerNamespaces = new Set<string>();
    const exportedRunnerKinds = new Map<string, RunnerKind>();
    let starRunnerReExport = false;
    let hasExplicitSuites = false;

    const registerRunnerBinding = (localName: string, exportedName: string): void => {
        if (exportedName === '*') {
            testRunnerNamespaces.add(localName);
            suiteCallNames.add(`${localName}.describe`);
            suiteCallNames.add(`${localName}.suite`);
            suiteCallNames.add(`${localName}.context`);
            testCallNames.add(`${localName}.it`);
            testCallNames.add(`${localName}.test`);
            suiteCallNames.add(`${localName}.test.describe`);
        } else if (exportedName === 'describe' || exportedName === 'suite' || exportedName === 'context') {
            suiteCallNames.add(localName);
        } else if (exportedName === 'it' || exportedName === 'test' || exportedName === 'default') {
            testCallNames.add(localName);
            if (exportedName === 'test' || exportedName === 'default') {
                testRunnerNamespaces.add(localName);
                suiteCallNames.add(`${localName}.describe`);
                suiteCallNames.add(`${localName}.suite`);
                suiteCallNames.add(`${localName}.context`);
                testCallNames.add(`${localName}.it`);
                testCallNames.add(`${localName}.test`);
                suiteCallNames.add(`${localName}.test.describe`);
            }
        }
    };

    const registerNamedFn = (def: NamedFnDef): void => {
        const list = namedFns.get(def.name) ?? [];

        list.push(def);
        namedFns.set(def.name, list);
    };

    const registerFnAlias = (alias: FnAliasDef): void => {
        const list = fnAliases.get(alias.name) ?? [];

        list.push(alias);
        fnAliases.set(alias.name, list);
    };

    const bindRhsValue = (targetName: string, rawRhs: AnyNode | null | undefined, declPos: number, isExported: boolean): void => {
        const rhs = unwrapExpr(rawRhs);

        if (rhs === null) return;

        const declLineIdx = offsetToLine(declPos);
        const strVal = getStringLiteralValue(rhs);

        if (strVal !== null) {
            singleCounts.set(targetName, (singleCounts.get(targetName) ?? 0) + 1);
            singleValues.set(targetName, strVal);
        }

        const arrVal = extractStringArray(rhs);

        if (arrVal !== null) arrayValues.set(targetName, arrVal);

        const req = extractRequireOrImportSpec(rhs);

        if (req !== null) {
            if (TEST_RUNNER_SPECIFIERS.has(req.spec)) {
                if (isExported) {
                    const kind = runnerKindForExport(req.prop);

                    if (kind !== null) exportedRunnerKinds.set(targetName, kind);
                } else {
                    registerRunnerBinding(targetName, req.prop);
                }
            } else {
                const targetAbs = resolveRelativeModule(repoRoot, sf.absPath, req.spec);

                if (targetAbs !== null) {
                    importedTargets.add(targetAbs);
                    if (isExported) {
                        reExports.set(targetName, { targetAbs, sourceName: req.prop });
                    } else {
                        importBindings.set(targetName, { targetAbs, exportedName: req.prop, importLineIdx: declLineIdx, singleBinding: true });
                    }
                }
            }

            return;
        }

        const fnBody = extractFunctionBody(rhs);

        if (fnBody !== null) {
            registerNamedFn({ name: targetName, declPos, declLineIdx, ...fnBody });

            return;
        }

        if (rhs.type === 'ObjectExpression') {
            registerObjectProps(targetName, rhs, isExported);

            return;
        }

        const chain = getMemberChain(rhs) ?? extractCallbackRefFromExpr(rhs);

        if (chain !== null) {
            const base = chain.replace(CALL_MODIFIER_RE, '');

            if (suiteCallNames.has(base)) {
                if (!isExported) suiteCallNames.add(targetName);
                else exportedRunnerKinds.set(targetName, 'suite');
                if (isExported && targetName !== 'default') suiteCallNames.add(targetName);
            } else if (testCallNames.has(base) && testRunnerNamespaces.has(base)) {
                if (!isExported || targetName !== 'default') registerRunnerBinding(targetName, 'default');
                if (isExported) exportedRunnerKinds.set(targetName, 'test-namespace');
            } else if (testCallNames.has(base)) {
                if (!isExported) testCallNames.add(targetName);
                else exportedRunnerKinds.set(targetName, 'test');
                if (isExported && targetName !== 'default') testCallNames.add(targetName);
            } else if (testRunnerNamespaces.has(base)) {
                if (!isExported || targetName !== 'default') registerRunnerBinding(targetName, '*');
                if (isExported) exportedRunnerKinds.set(targetName, 'namespace');
            } else if (chain !== targetName) {
                registerFnAlias({ name: targetName, target: chain, declPos, declLineIdx });
            }
        }
    };

    const registerObjectProps = (objPrefix: string, objNode: AnyNode, exposeDefaultTopLevel: boolean): void => {
        for (const prop of (objNode['properties'] as AnyNode[]) ?? []) {
            const propPos = prop.start;
            const propLine = offsetToLine(propPos);

            if (prop.type === 'SpreadElement') {
                const arg = unwrapExpr(prop['argument'] as AnyNode);
                const req = extractRequireOrImportSpec(arg);

                if (req !== null) {
                    if (TEST_RUNNER_SPECIFIERS.has(req.spec)) {
                        exportedRunnerKinds.set(objPrefix, 'namespace');
                        if (objPrefix === 'default') starRunnerReExport = true;
                    } else {
                        const targetAbs = resolveRelativeModule(repoRoot, sf.absPath, req.spec);

                        if (targetAbs !== null) {
                            importedTargets.add(targetAbs);
                            reExports.set(objPrefix, { targetAbs, sourceName: '*' });
                            if (objPrefix === 'default') starReExports.push(targetAbs);
                        }
                    }
                } else {
                    const chain = getMemberChain(arg) ?? extractCallbackRefFromExpr(arg);

                    if (chain !== null) {
                        if (testRunnerNamespaces.has(chain)) {
                            exportedRunnerKinds.set(objPrefix, 'namespace');
                            if (objPrefix === 'default') starRunnerReExport = true;
                        } else if (chain !== objPrefix) {
                            registerFnAlias({ name: objPrefix, target: chain, declPos: propPos, declLineIdx: propLine });
                        }
                    }
                }

                continue;
            }

            if (prop.type !== 'Property') continue;

            let propName: string | null = null;
            const key = prop['key'] as AnyNode;

            if (!prop['computed'] && key.type === 'Identifier') propName = key['name'] as string;
            else propName = getStringLiteralValue(key);

            if (propName === null) continue;

            const memberKey = `${objPrefix}.${propName}`;
            const val = prop['value'] as AnyNode;

            bindRhsValue(memberKey, val, propPos, true);

            if (exposeDefaultTopLevel && objPrefix === 'default') {
                bindRhsValue(propName, val, propPos, true);
            }
        }
    };

    const handleVariableDeclarator = (decl: AnyNode, isExported: boolean): void => {
        const id = decl['id'] as AnyNode;
        const init = unwrapExpr(decl['init'] as AnyNode);

        if (init === null) return;

        const declPos = decl.start;
        const declLineIdx = offsetToLine(declPos);

        if (id.type === 'Identifier') {
            bindRhsValue(id['name'] as string, init, declPos, isExported);

            return;
        }

        if (id.type === 'ObjectPattern') {
            const props = (id['properties'] as AnyNode[]) ?? [];
            const pairs: { exported: string; local: string }[] = [];

            for (const p of props) {
                if (p.type !== 'Property') continue;
                const k = p['key'] as AnyNode;
                const v = p['value'] as AnyNode;
                const expName = !p['computed'] && k.type === 'Identifier' ? (k['name'] as string) : getStringLiteralValue(k);
                const locName = v.type === 'Identifier' ? (v['name'] as string)
                    : (v.type === 'AssignmentPattern' && (v['left'] as AnyNode)?.type === 'Identifier' ? ((v['left'] as AnyNode)['name'] as string) : null);

                if (expName !== null && locName !== null) pairs.push({ exported: expName, local: locName });
            }

            const req = extractRequireOrImportSpec(init);

            if (req !== null) {
                if (TEST_RUNNER_SPECIFIERS.has(req.spec)) {
                    for (const p of pairs) registerRunnerBinding(p.local, p.exported);
                } else {
                    const targetAbs = resolveRelativeModule(repoRoot, sf.absPath, req.spec);

                    if (targetAbs !== null) {
                        importedTargets.add(targetAbs);
                        const singleBinding = pairs.length === 1;

                        for (const p of pairs) {
                            const expName = req.prop === '*' ? p.exported : `${req.prop}.${p.exported}`;

                            importBindings.set(p.local, { targetAbs, exportedName: expName, importLineIdx: declLineIdx, singleBinding });
                        }
                    }
                }

                return;
            }

            const sourceKey = getMemberChain(init) ?? extractCallbackRefFromExpr(init);

            if (sourceKey !== null) {
                for (const p of pairs) {
                    if (testRunnerNamespaces.has(sourceKey)) {
                        registerRunnerBinding(p.local, p.exported);
                    } else {
                        registerFnAlias({ name: p.local, target: `${sourceKey}.${p.exported}`, declPos, declLineIdx });
                    }
                }
            }

            return;
        }

        if (id.type === 'ArrayPattern' && init.type === 'ArrayExpression') {
            const lhsElems = (id['elements'] as (AnyNode | null)[]) ?? [];
            const rhsElems = (init['elements'] as (AnyNode | null)[]) ?? [];

            for (let idx = 0; idx < lhsElems.length && idx < rhsElems.length; idx += 1) {
                const lhs = lhsElems[idx];

                if (lhs?.type === 'Identifier' && rhsElems[idx] !== null) {
                    bindRhsValue(lhs['name'] as string, rhsElems[idx], declPos, isExported);
                }
            }
        }
    };

    const visit = (node: AnyNode | null | undefined, exported = false): void => {
        if (node === null || node === undefined || typeof node !== 'object') return;

        switch (node.type) {
            case 'ImportDeclaration': {
                const spec = getStringLiteralValue(node['source'] as AnyNode) ?? '';
                const isTestRunner = TEST_RUNNER_SPECIFIERS.has(spec);
                const targetAbs = resolveRelativeModule(repoRoot, sf.absPath, spec);

                if (targetAbs !== null) importedTargets.add(targetAbs);

                const specs = (node['specifiers'] as AnyNode[]) ?? [];
                const singleBinding = specs.length === 1;
                const importLineIdx = offsetToLine(node.start);

                for (const s of specs) {
                    const local = (s['local'] as AnyNode)?.['name'] as string | undefined;

                    if (!local) continue;

                    const exportedName = s.type === 'ImportNamespaceSpecifier'
                        ? '*'
                        : s.type === 'ImportDefaultSpecifier'
                            ? 'default'
                            : ((s['imported'] as AnyNode)?.['name'] as string ?? getStringLiteralValue(s['imported'] as AnyNode) ?? local);

                    if (isTestRunner) {
                        registerRunnerBinding(local, exportedName);
                    } else if (targetAbs !== null) {
                        importBindings.set(local, { targetAbs, exportedName, importLineIdx, singleBinding });
                    }
                }

                return;
            }

            case 'ExportAllDeclaration': {
                const spec = getStringLiteralValue(node['source'] as AnyNode) ?? '';
                const exportedId = node['exported'] as AnyNode | null;
                const aliasName = exportedId === null ? null : (exportedId.type === 'Identifier' ? (exportedId['name'] as string) : getStringLiteralValue(exportedId));

                if (TEST_RUNNER_SPECIFIERS.has(spec)) {
                    if (aliasName !== null) exportedRunnerKinds.set(aliasName, 'namespace');
                    else starRunnerReExport = true;
                } else {
                    const targetAbs = resolveRelativeModule(repoRoot, sf.absPath, spec);

                    if (targetAbs !== null) {
                        importedTargets.add(targetAbs);
                        if (aliasName !== null) reExports.set(aliasName, { targetAbs, sourceName: '*' });
                        else starReExports.push(targetAbs);
                    }
                }

                return;
            }

            case 'ExportNamedDeclaration': {
                const decl = node['declaration'] as AnyNode | null;

                if (decl !== null) {
                    visit(decl, true);

                    return;
                }

                const spec = node['source'] !== null ? (getStringLiteralValue(node['source'] as AnyNode) ?? '') : null;
                const isTestRunner = spec !== null && TEST_RUNNER_SPECIFIERS.has(spec);
                const targetAbs = spec !== null ? resolveRelativeModule(repoRoot, sf.absPath, spec) : null;

                if (targetAbs !== null) importedTargets.add(targetAbs);

                for (const s of (node['specifiers'] as AnyNode[]) ?? []) {
                    const localNode = s['local'] as AnyNode;
                    const expNode = s['exported'] as AnyNode;
                    const orig = localNode.type === 'Identifier' ? (localNode['name'] as string) : (getStringLiteralValue(localNode) ?? '');
                    const exp = expNode.type === 'Identifier' ? (expNode['name'] as string) : (getStringLiteralValue(expNode) ?? orig);

                    if (isTestRunner) {
                        const kind = runnerKindForExport(orig);

                        if (kind !== null) exportedRunnerKinds.set(exp, kind);
                    } else if (targetAbs !== null) {
                        reExports.set(exp, { targetAbs, sourceName: orig });
                    } else {
                        localExportAliases.set(exp, orig);
                        if (suiteCallNames.has(orig)) exportedRunnerKinds.set(exp, 'suite');
                        else if (testCallNames.has(orig) && testRunnerNamespaces.has(orig)) exportedRunnerKinds.set(exp, 'test-namespace');
                        else if (testCallNames.has(orig)) exportedRunnerKinds.set(exp, 'test');
                        else if (testRunnerNamespaces.has(orig)) exportedRunnerKinds.set(exp, 'namespace');
                    }
                }

                return;
            }

            case 'ExportDefaultDeclaration': {
                const decl = node['declaration'] as AnyNode;

                bindRhsValue('default', decl, node.start, true);
                visitChildren(decl);

                return;
            }

            case 'FunctionDeclaration': {
                const id = node['id'] as AnyNode | null;
                const fnBody = extractFunctionBody(node);

                if (id?.type === 'Identifier' && fnBody !== null) {
                    registerNamedFn({ name: id['name'] as string, declPos: node.start, declLineIdx: offsetToLine(node.start), ...fnBody });
                }

                visitChildren(node['body'] as AnyNode);

                return;
            }

            case 'VariableDeclaration': {
                for (const d of (node['declarations'] as AnyNode[]) ?? []) {
                    handleVariableDeclarator(d, exported);
                    visitChildren(d['init'] as AnyNode);
                }

                return;
            }

            case 'AssignmentExpression': {
                const leftChain = getMemberChain(node['left'] as AnyNode);

                if (leftChain === 'module.exports') {
                    bindRhsValue('default', node['right'] as AnyNode, node.start, true);
                } else if (leftChain !== null && (leftChain.startsWith('module.exports.') || leftChain.startsWith('exports.'))) {
                    const expName = leftChain.replace(/^(?:module\.exports|exports)\./, '');

                    bindRhsValue(expName, node['right'] as AnyNode, node.start, true);
                }

                visitChildren(node['right'] as AnyNode);

                return;
            }

            case 'ForOfStatement': {
                const left = node['left'] as AnyNode;
                let loopVar: string | null = null;

                if (left.type === 'VariableDeclaration') {
                    const firstId = ((left['declarations'] as AnyNode[])?.[0]?.['id'] as AnyNode | undefined);

                    if (firstId?.type === 'Identifier') loopVar = firstId['name'] as string;
                } else if (left.type === 'Identifier') {
                    loopVar = left['name'] as string;
                }

                const right = unwrapExpr(node['right'] as AnyNode);
                const items = extractStringArray(right)
                    ?? (right?.type === 'Identifier' ? arrayValues.get(right['name'] as string) ?? null : null);
                const body = node['body'] as AnyNode;

                if (loopVar !== null && items !== null) {
                    loopSpans.push({
                        name: loopVar,
                        items,
                        bodyStart: body.start,
                        bodyEnd: body.type === 'BlockStatement' ? body.end - 1 : body.end,
                    });
                }

                visitChildren(body);

                return;
            }

            case 'ImportExpression': {
                const spec = getStringLiteralValue(node['source'] as AnyNode);

                if (spec !== null) {
                    const targetAbs = resolveRelativeModule(repoRoot, sf.absPath, spec);

                    if (targetAbs !== null) importedTargets.add(targetAbs);
                }

                return;
            }

            case 'CallExpression': {
                const callee = unwrapExpr(node['callee'] as AnyNode);
                const args = (node['arguments'] as AnyNode[]) ?? [];

                // Side-effect `require('./x')`.
                if (callee?.type === 'Identifier' && callee['name'] === 'require' && args.length >= 1) {
                    const spec = getStringLiteralValue(args[0]);

                    if (spec !== null) {
                        const targetAbs = resolveRelativeModule(repoRoot, sf.absPath, spec);

                        if (targetAbs !== null) importedTargets.add(targetAbs);
                    }

                    return;
                }

                // `[...].forEach((x) => { ... })` or `arr.forEach((x) => { ... })`.
                if (callee?.type === 'MemberExpression' && !callee['computed'] && (callee['property'] as AnyNode)?.['name'] === 'forEach' && args.length >= 1) {
                    const obj = unwrapExpr(callee['object'] as AnyNode);
                    const items = extractStringArray(obj)
                        ?? (obj?.type === 'Identifier' ? arrayValues.get(obj['name'] as string) ?? null : null);
                    const cb = extractFunctionBody(args[0]);

                    if (items !== null && cb !== null && cb.params[0]) {
                        loopSpans.push({ name: cb.params[0]!, items, bodyStart: cb.bodyStart, bodyEnd: cb.bodyEnd });
                    }

                    visitChildren(args[0]);

                    return;
                }

                // Curried parameterized Vitest/Jest calls:
                //   `test.each([...])('title %i', fn)` / `it.concurrent.each(rows)('title $a', fn)`
                //   `describe.each([...])('suite %s', fn)` / `test.for([...])('title %s', fn)`
                //   `test.each\`...\``('title $a', fn)
                let curriedParamKind: 'suite' | 'test' | null = null;

                if (callee?.type === 'CallExpression' || callee?.type === 'TaggedTemplateExpression') {
                    const innerCallee = callee.type === 'CallExpression'
                        ? unwrapExpr(callee['callee'] as AnyNode)
                        : unwrapExpr(callee['tag'] as AnyNode);
                    const innerChain = getMemberChain(innerCallee);

                    if (innerChain !== null && /\.(?:each|for)$/.test(innerChain)) {
                        const innerBase = innerChain.replace(/\.(?:each|for)$/, '').replace(CALL_MODIFIER_RE, '');

                        if (suiteCallNames.has(innerBase)) curriedParamKind = 'suite';
                        else if (testCallNames.has(innerBase)) curriedParamKind = 'test';
                    }
                }

                // Inline `require('node:test').describe(...)` or `(await import('node:test')).it(...)`.
                const inlineReq = curriedParamKind !== null ? null : extractRequireOrImportSpec(callee);
                const inlineRunnerKind = inlineReq !== null && TEST_RUNNER_SPECIFIERS.has(inlineReq.spec)
                    ? runnerKindForExport(inlineReq.prop.replace(CALL_MODIFIER_RE, ''))
                    : null;

                const calleeChain = (curriedParamKind !== null || inlineRunnerKind !== null) ? null : getMemberChain(callee);
                const baseCallee = (calleeChain ?? '').replace(CALL_MODIFIER_RE, '');
                const isKnownSuiteCall = curriedParamKind === 'suite' || inlineRunnerKind === 'suite' || (calleeChain !== null && suiteCallNames.has(baseCallee));
                const isKnownTestCall = curriedParamKind === 'test' || inlineRunnerKind === 'test' || inlineRunnerKind === 'test-namespace'
                    || (calleeChain !== null && !isKnownSuiteCall && testCallNames.has(baseCallee));

                if ((isKnownSuiteCall || isKnownTestCall) && args.length >= 1) {
                    const titleArg = sourceText.slice(args[0]!.start, args[0]!.end).trim();

                    if (titleArg !== '') {
                        if (isKnownSuiteCall) hasExplicitSuites = true;

                        let inlineBody: { bodyStart: number; bodyEnd: number } | null = null;
                        const candidateCallbackRefs: string[] = [];

                        for (let a = 1; a < args.length; a += 1) {
                            const fn = extractFunctionBody(args[a]);

                            if (fn !== null) {
                                inlineBody = { bodyStart: fn.bodyStart, bodyEnd: fn.bodyEnd };
                                break;
                            }
                        }

                        if (inlineBody === null) {
                            for (let a = 1; a < args.length; a += 1) {
                                const ref = extractCallbackRefFromExpr(args[a]);

                                if (ref !== null) candidateCallbackRefs.push(ref);
                            }
                        }

                        if (inlineBody !== null) {
                            suiteSpans.push({
                                sf,
                                titleArg,
                                lineIdx: offsetToLine(node.start),
                                explicitSuite: isKnownSuiteCall,
                                bodyStart: inlineBody.bodyStart,
                                bodyEnd: inlineBody.bodyEnd,
                            });
                        }

                        callDecls.push({
                            kind: isKnownSuiteCall ? 'suite' : 'test',
                            callPos: node.start,
                            lineIdx: offsetToLine(node.start),
                            titleEndLineIdx: offsetToLine(args[0]!.end),
                            titleArg,
                            inlineBody,
                            candidateCallbackRefs,
                            hasCallbackArg: args.length > 1,
                        });
                    }
                } else if (calleeChain !== null && !/\.(?:forEach|map|filter|flatMap|reduce)$/.test(calleeChain)) {
                    const parsedArgs: HelperCallArg[] = args.map((arg) => {
                        const fn = extractFunctionBody(arg);
                        const inlineBody = fn === null ? null : { bodyStart: fn.bodyStart, bodyEnd: fn.bodyEnd };
                        const callbackRef = inlineBody === null ? extractCallbackRefFromExpr(arg) : null;

                        return { text: sourceText.slice(arg.start, arg.end).trim(), inlineBody, callbackRef };
                    });

                    helperCalls.push({
                        name: calleeChain,
                        callPos: node.start,
                        callLineIdx: offsetToLine(node.start),
                        titleEndLineIdx: args[0] !== undefined ? offsetToLine(args[0].end) : offsetToLine(node.start),
                        args: parsedArgs,
                    });
                } else if (callee?.type === 'MemberExpression' && !callee['computed'] && args.length >= 2) {
                    // Chained call like `getRunner().describe('Tax', ...)` or `(await import('node:test')).describe(...)`.
                    const propName = (callee['property'] as AnyNode)?.['name'] as string | undefined;

                    if (propName !== undefined && (suiteCallNames.has(propName) || testCallNames.has(propName))) {
                        const isSuite = suiteCallNames.has(propName);
                        const titleArg = sourceText.slice(args[0]!.start, args[0]!.end).trim();

                        if (titleArg !== '') {
                            if (isSuite) hasExplicitSuites = true;
                            let inlineBody: { bodyStart: number; bodyEnd: number } | null = null;
                            const candidateCallbackRefs: string[] = [];

                            for (let a = 1; a < args.length; a += 1) {
                                const fn = extractFunctionBody(args[a]);

                                if (fn !== null) {
                                    inlineBody = { bodyStart: fn.bodyStart, bodyEnd: fn.bodyEnd };
                                    break;
                                }
                            }

                            if (inlineBody === null) {
                                for (let a = 1; a < args.length; a += 1) {
                                    const ref = extractCallbackRefFromExpr(args[a]);

                                    if (ref !== null) candidateCallbackRefs.push(ref);
                                }
                            }

                            if (inlineBody !== null) {
                                suiteSpans.push({
                                    sf,
                                    titleArg,
                                    lineIdx: offsetToLine(node.start),
                                    explicitSuite: isSuite,
                                    bodyStart: inlineBody.bodyStart,
                                    bodyEnd: inlineBody.bodyEnd,
                                });
                            }

                            callDecls.push({
                                kind: isSuite ? 'suite' : 'test',
                                callPos: node.start,
                                lineIdx: offsetToLine(node.start),
                                titleEndLineIdx: offsetToLine(args[0]!.end),
                                titleArg,
                                inlineBody,
                                candidateCallbackRefs,
                                hasCallbackArg: args.length > 1,
                            });
                        }
                    }
                }

                // Recurse into arguments (and callee only if not a plain member chain or curried .each/.for) to capture nested suites/tests.
                if (calleeChain === null && curriedParamKind === null) visit(callee);
                for (const arg of args) visit(arg);

                return;
            }

            default:
                visitChildren(node);
        }
    };

    const visitChildren = (node: AnyNode | null | undefined): void => {
        if (node === null || node === undefined || typeof node !== 'object') return;

        for (const [key, value] of Object.entries(node)) {
            if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue;

            if (Array.isArray(value)) {
                for (const item of value) {
                    if (item !== null && typeof item === 'object' && typeof (item as AnyNode).type === 'string') {
                        visit(item as AnyNode);
                    }
                }
            } else if (value !== null && typeof value === 'object' && typeof (value as AnyNode).type === 'string') {
                visit(value as AnyNode);
            }
        }
    };

    if (program !== null) {
        for (const stmt of program.body) {
            visit(stmt as AnyNode);
        }
    }

    for (const [name, count] of singleCounts) {
        if (count === 1) baseBindings.set(name, [singleValues.get(name)!]);
    }

    loopSpans.sort((a, b) => a.bodyStart - b.bodyStart || b.bodyEnd - a.bodyEnd);

    const allNamedFnBodies: { bodyStart: number; bodyEnd: number }[] = [];

    for (const list of namedFns.values()) {
        for (const def of list) {
            allNamedFnBodies.push({ bodyStart: def.bodyStart, bodyEnd: def.bodyEnd });
        }
    }

    const allScopeRegions: { bodyStart: number; bodyEnd: number }[] = [
        ...allNamedFnBodies,
        ...callDecls.flatMap((c) => (c.inlineBody === null ? [] : [c.inlineBody])),
        ...helperCalls.flatMap((h) => h.args.flatMap((a) => (a.inlineBody === null ? [] : [a.inlineBody]))),
    ];

    return {
        sf,
        isPhp: false,
        sourceText,
        sourceLen,
        lineStarts,
        baseBindings,
        suiteSpans,
        loopSpans,
        callDecls,
        namedFns,
        fnAliases,
        helperCalls,
        hasExplicitSuites,
        importBindings,
        importedTargets,
        reExports,
        starReExports,
        localExportAliases,
        suiteCallNames,
        testCallNames,
        testRunnerNamespaces,
        exportedRunnerKinds,
        starRunnerReExport,
        allNamedFnBodies,
        allScopeRegions,
        offsetToLine,
    };
}
