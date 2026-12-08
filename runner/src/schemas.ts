import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Ajv2020Module from 'ajv/dist/2020.js';
import type { ErrorObject, ValidateFunction } from 'ajv';

const Ajv2020 = Ajv2020Module.default;

export const schemaDirectory = fileURLToPath(new URL('../../schema/', import.meta.url));

export function loadSchema(fileName: string): Record<string, unknown> {
    return JSON.parse(readFileSync(schemaDirectory + fileName, 'utf8')) as Record<string, unknown>;
}

/**
 * strictRequired is off because a conditional `then: { required: [...] }` names
 * properties that the surrounding object declares, which is ordinary JSON Schema.
 */
const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false, allowUnionTypes: true });

export const punchListSchema = loadSchema('punchlist.schema.json');
export const punchListV2Schema = loadSchema('punchlist.v2.schema.json');
export const resultSchema = loadSchema('result.schema.json');
export const resultPhaseSchema = loadSchema('result.phase.schema.json');
export const endpointSchema = loadSchema('endpoint.schema.json');
export const rulesSchema = loadSchema('rules.schema.json');
export const findingSchema = loadSchema('finding.schema.json');

/**
 * The result schema as the runtimes receive it. Claude Code's --json-schema
 * rejects the draft 2020-12 $schema reference, and none of them needs $id.
 * Any external $ref to `urn:ladstack:schema:finding:1` is inlined so standalone
 * CLI validators can parse it without a registry.
 */
const inlineFindingSchema: Record<string, unknown> = Object.fromEntries(
    Object.entries(findingSchema).filter(([keyword]) => keyword !== '$schema' && keyword !== '$id'),
);

export const runtimeResultSchema: Record<string, unknown> = (() => {
    const base = Object.fromEntries(
        Object.entries(resultSchema).filter(([keyword]) => keyword !== '$schema' && keyword !== '$id'),
    );
    const props = { ...((base['properties'] ?? {}) as Record<string, unknown>) };

    if (props['formalFindings'] !== undefined) {
        props['formalFindings'] = {
            type: 'array',
            description: 'Optional Wave 3 subject-bound formal Astra findings (including findings with null v1 location).',
            items: inlineFindingSchema,
        };
    }

    return { ...base, properties: props };
})();

export const benchSchema = loadSchema('bench.schema.json');

export const punchListShape: ValidateFunction = ajv.compile(punchListSchema);
export const punchListV2Shape: ValidateFunction = ajv.compile(punchListV2Schema);
export const rulesShape: ValidateFunction = ajv.compile(rulesSchema);
export const findingShape: ValidateFunction = ajv.compile(findingSchema);
/** Compiled after findingSchema, whose $id it references for optional formalFindings. */
export const resultShape: ValidateFunction = ajv.compile(resultSchema);
/** Compiled after resultSchema and findingSchema, whose $ids it references. */
export const resultPhaseShape: ValidateFunction = ajv.compile(resultPhaseSchema);
export const endpointShape: ValidateFunction = ajv.compile(endpointSchema);
/** Compiled after the punch-list schema, whose definitions it names by that schema's $id. */
export const benchShape: ValidateFunction = ajv.compile(benchSchema);

/** Compiles an arbitrary JSON Schema (e.g. a projected phase wire schema) with the repository's AJV 2020 settings. */
export function compileSchema(schema: Record<string, unknown>): ValidateFunction {
    return ajv.compile(schema);
}

/**
 * Turns Ajv errors into one readable line each. The wrapper errors that `if`/`then`
 * adds on top of the real failure are dropped.
 *
 * @param describePath Renders a JSON pointer, so callers can name the task an error belongs to.
 */
export function describeSchemaErrors(errors: ErrorObject[] | null | undefined, describePath: (pointer: string) => string): string[] {
    return (errors ?? [])
        .filter((error) => error.keyword !== 'if')
        .map((error) => {
            const where = describePath(error.instancePath);

            switch (error.keyword) {
                case 'additionalProperties':
                    return `${where}: unknown field "${String(error.params['additionalProperty'])}"`;
                case 'required':
                    return `${where}: missing required field "${String(error.params['missingProperty'])}"`;
                case 'enum':
                    return `${where}: must be one of ${(error.params['allowedValues'] as unknown[]).map(String).join(', ')}`;
                case 'const':
                    return `${where}: must be ${JSON.stringify(error.params['allowedValue'])}`;
                default:
                    return `${where}: ${error.message ?? 'is invalid'}`;
            }
        });
}
