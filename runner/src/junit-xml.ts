import iconv from 'iconv-lite';
import { SaxesParser } from 'saxes';

export interface XmlElement {
    tag: string;
    attrs: Record<string, string>;
    children: XmlElement[];
    text: string;
}

const US_ASCII_ALIASES = new Set([
    'us-ascii', 'ascii', 'ansi_x3.4-1968', 'ansi_x3.4-1986', 'iso-ir-6',
    'iso646-us', 'iso_646.irv:1991', 'us', 'ibm367', 'cp367', 'csascii',
]);

const LATIN1_ALIASES = new Set([
    'iso-8859-1', 'iso_8859-1', 'iso_8859-1:1987', 'iso-ir-100',
    'latin1', 'latin-1', 'l1', 'ibm819', 'cp819', 'csisolatin1', 'iso8859-1', 'iso88591',
]);

/** Single-byte legacy encodings supported via `iconv-lite` (prototype-safe Map; excludes non-standard aliases like `win-1252`). */
const ICONV_SINGLE_BYTE_MAP = new Map<string, string>([
    ['windows-1250', 'win1250'], ['cp1250', 'win1250'], ['x-cp1250', 'win1250'],
    ['windows-1251', 'win1251'], ['cp1251', 'win1251'],
    ['windows-1252', 'win1252'], ['cp1252', 'win1252'],
    ['windows-1253', 'win1253'], ['cp1253', 'win1253'],
    ['windows-1254', 'win1254'], ['cp1254', 'win1254'],
    ['windows-1255', 'win1255'], ['cp1255', 'win1255'],
    ['windows-1256', 'win1256'], ['cp1256', 'win1256'],
    ['windows-1257', 'win1257'], ['cp1257', 'win1257'],
    ['windows-1258', 'win1258'], ['cp1258', 'win1258'],
    ['cp437', 'cp437'], ['ibm437', 'cp437'], ['437', 'cp437'], ['cspc8codepage437', 'cp437'],
    ['cp850', 'cp850'], ['ibm850', 'cp850'], ['850', 'cp850'],
    ['cp866', 'cp866'], ['ibm866', 'cp866'], ['866', 'cp866'], ['csibm866', 'cp866'],
    ['iso-8859-2', 'iso-8859-2'], ['iso_8859-2', 'iso-8859-2'], ['iso8859-2', 'iso-8859-2'], ['iso88592', 'iso-8859-2'], ['latin2', 'iso-8859-2'], ['latin-2', 'iso-8859-2'], ['l2', 'iso-8859-2'], ['csisolatin2', 'iso-8859-2'],
    ['iso-8859-3', 'iso-8859-3'], ['iso_8859-3', 'iso-8859-3'], ['iso8859-3', 'iso-8859-3'], ['iso88593', 'iso-8859-3'], ['latin3', 'iso-8859-3'], ['latin-3', 'iso-8859-3'], ['l3', 'iso-8859-3'], ['csisolatin3', 'iso-8859-3'],
    ['iso-8859-4', 'iso-8859-4'], ['iso_8859-4', 'iso-8859-4'], ['iso8859-4', 'iso-8859-4'], ['iso88594', 'iso-8859-4'], ['latin4', 'iso-8859-4'], ['latin-4', 'iso-8859-4'], ['l4', 'iso-8859-4'], ['csisolatin4', 'iso-8859-4'],
    ['iso-8859-5', 'iso-8859-5'], ['iso_8859-5', 'iso-8859-5'], ['iso8859-5', 'iso-8859-5'], ['iso88595', 'iso-8859-5'], ['cyrillic', 'iso-8859-5'],
    ['iso-8859-6', 'iso-8859-6'], ['iso_8859-6', 'iso-8859-6'], ['iso8859-6', 'iso-8859-6'], ['iso88596', 'iso-8859-6'], ['arabic', 'iso-8859-6'],
    ['iso-8859-7', 'iso-8859-7'], ['iso_8859-7', 'iso-8859-7'], ['iso8859-7', 'iso-8859-7'], ['iso88597', 'iso-8859-7'], ['greek', 'iso-8859-7'],
    ['iso-8859-8', 'iso-8859-8'], ['iso_8859-8', 'iso-8859-8'], ['iso8859-8', 'iso-8859-8'], ['iso88598', 'iso-8859-8'], ['hebrew', 'iso-8859-8'],
    ['iso-8859-9', 'iso-8859-9'], ['iso_8859-9', 'iso-8859-9'], ['iso8859-9', 'iso-8859-9'], ['iso88599', 'iso-8859-9'], ['latin5', 'iso-8859-9'], ['latin-5', 'iso-8859-9'], ['l5', 'iso-8859-9'],
    ['iso-8859-10', 'iso-8859-10'], ['iso_8859-10', 'iso-8859-10'], ['iso8859-10', 'iso-8859-10'], ['iso885910', 'iso-8859-10'], ['latin6', 'iso-8859-10'], ['latin-6', 'iso-8859-10'], ['l6', 'iso-8859-10'],
    ['iso-8859-11', 'iso-8859-11'], ['iso_8859-11', 'iso-8859-11'], ['iso8859-11', 'iso-8859-11'], ['iso885911', 'iso-8859-11'],
    ['iso-8859-13', 'iso-8859-13'], ['iso_8859-13', 'iso-8859-13'], ['iso8859-13', 'iso-8859-13'], ['iso885913', 'iso-8859-13'],
    ['iso-8859-14', 'iso-8859-14'], ['iso_8859-14', 'iso-8859-14'], ['iso8859-14', 'iso-8859-14'], ['iso885914', 'iso-8859-14'],
    ['iso-8859-15', 'iso-8859-15'], ['iso_8859-15', 'iso-8859-15'], ['iso8859-15', 'iso-8859-15'], ['iso885915', 'iso-8859-15'], ['latin9', 'iso-8859-15'], ['latin-9', 'iso-8859-15'], ['l9', 'iso-8859-15'],
    ['iso-8859-16', 'iso-8859-16'], ['iso_8859-16', 'iso-8859-16'], ['iso8859-16', 'iso-8859-16'], ['iso885916', 'iso-8859-16'],
    ['koi8-r', 'koi8-r'], ['cskoi8r', 'koi8-r'],
    ['koi8-u', 'koi8-u'],
    ['macintosh', 'macintosh'], ['mac', 'macintosh'], ['csmacintosh', 'macintosh'],
    ['mac_roman', 'macroman'], ['macroman', 'macroman'], ['x-mac-roman', 'macroman'],
]);

const WIN1252_UNDEFINED_BYTES = new Set([0x81, 0x8D, 0x8F, 0x90, 0x9D]);

function extractXmlDeclEncoding(text: string): string | null {
    if (!text.startsWith('<?xml')) return null;
    const afterTarget = text[5];

    if (afterTarget !== ' ' && afterTarget !== '\t' && afterTarget !== '\r' && afterTarget !== '\n') return null;
    const end = text.indexOf('?>', 5);

    if (end === -1) return null;
    const match = /\sencoding\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(text.slice(5, end));

    return match === null ? null : (match[1] ?? match[2] ?? '');
}

function extractXmlDeclEncodingFrom8BitBytes(payload: Uint8Array): string | null {
    if (payload.length < 6) return null;
    if (payload[0] !== 0x3C || payload[1] !== 0x3F || payload[2] !== 0x78 || payload[3] !== 0x6D || payload[4] !== 0x6C) {
        return null;
    }

    const ws = payload[5]!;

    if (ws !== 0x20 && ws !== 0x09 && ws !== 0x0A && ws !== 0x0D) return null;

    let end = -1;

    for (let i = 5; i + 1 < payload.length; i += 1) {
        if (payload[i] === 0x3F && payload[i + 1] === 0x3E) {
            end = i + 2;
            break;
        }
    }

    if (end === -1) return null;

    return extractXmlDeclEncoding(Buffer.from(payload.buffer, payload.byteOffset, end).toString('latin1'));
}

/**
 * Decodes raw XML bytes strictly into UTF-16 JS text using Node's fatal `TextDecoder` and `iconv-lite`.
 * Rejects UTF-32, duplicate BOMs, truncated UTF-16, lone surrogates, BOM/declaration mismatches,
 * undefined Windows-1252 C1 bytes, non-ASCII bytes in US-ASCII, and unknown/unsupported encodings.
 */
export function decodeXmlBytes(raw: Uint8Array): { ok: true; text: string } | { ok: false; reason: string } {
    const len = raw.length;

    if (len === 0) return { ok: false, reason: 'missing JUnit XML report' };

    if (
        len >= 4
        && (
            (raw[0] === 0x00 && raw[1] === 0x00 && raw[2] === 0xFE && raw[3] === 0xFF)
            || (raw[0] === 0xFF && raw[1] === 0xFE && raw[2] === 0x00 && raw[3] === 0x00)
            || (raw[0] === 0x00 && raw[1] === 0x00 && raw[2] === 0x00 && raw[3] === 0x3C)
            || (raw[0] === 0x3C && raw[1] === 0x00 && raw[2] === 0x00 && raw[3] === 0x00)
        )
    ) {
        return { ok: false, reason: 'malformed JUnit XML report: unsupported UTF-32 encoding' };
    }

    let family: 'utf-8' | 'utf-16le' | 'utf-16be' | '8bit' = '8bit';
    let payload: Uint8Array = raw;
    let hadBom = false;

    if (len >= 3 && raw[0] === 0xEF && raw[1] === 0xBB && raw[2] === 0xBF) {
        family = 'utf-8';
        payload = raw.subarray(3);
        hadBom = true;
    } else if (len >= 2 && raw[0] === 0xFF && raw[1] === 0xFE) {
        family = 'utf-16le';
        payload = raw.subarray(2);
        hadBom = true;
    } else if (len >= 2 && raw[0] === 0xFE && raw[1] === 0xFF) {
        family = 'utf-16be';
        payload = raw.subarray(2);
        hadBom = true;
    } else if (len >= 2) {
        const isXmlWsByte = (b: number): boolean => b === 0x20 || b === 0x09 || b === 0x0A || b === 0x0D;
        let lePos = 0;

        while (lePos + 1 < len && isXmlWsByte(raw[lePos]!) && raw[lePos + 1] === 0x00) lePos += 2;
        if (lePos + 1 < len && raw[lePos] === 0x3C && raw[lePos + 1] === 0x00) {
            family = 'utf-16le';
        } else {
            let bePos = 0;

            while (bePos + 1 < len && raw[bePos] === 0x00 && isXmlWsByte(raw[bePos + 1]!)) bePos += 2;
            if (bePos + 1 < len && raw[bePos] === 0x00 && raw[bePos + 1] === 0x3C) {
                family = 'utf-16be';
            }
        }
    }

    if (family === 'utf-16le' || family === 'utf-16be') {
        if (payload.length % 2 !== 0) {
            return { ok: false, reason: 'malformed JUnit XML report: truncated UTF-16 byte sequence' };
        }

        let text: string;

        try {
            text = new TextDecoder(family, { fatal: true, ignoreBOM: true }).decode(payload);
        } catch {
            return { ok: false, reason: `malformed JUnit XML report: invalid ${family.toUpperCase()} byte sequence` };
        }

        if (text.length > 0 && text.charCodeAt(0) === 0xFEFF) {
            return { ok: false, reason: 'malformed JUnit XML report: duplicate or unexpected leading BOM' };
        }

        const declEnc = extractXmlDeclEncoding(text);

        if (declEnc !== null) {
            const norm = declEnc.toLowerCase();
            const allowed = family === 'utf-16le'
                ? (norm === 'utf-16' || norm === 'utf-16le')
                : (norm === 'utf-16' || norm === 'utf-16be');

            if (!allowed) {
                return { ok: false, reason: `malformed JUnit XML report: encoding "${declEnc}" does not match ${family.toUpperCase()} byte stream` };
            }
        }

        return { ok: true, text };
    }

    const declEnc = extractXmlDeclEncodingFrom8BitBytes(payload);
    const norm = declEnc === null ? null : declEnc.toLowerCase();

    if (norm === null || norm === 'utf-8') {
        let text: string;

        try {
            text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(payload);
        } catch {
            return { ok: false, reason: 'malformed JUnit XML report: invalid UTF-8 byte sequence' };
        }

        if (text.length > 0 && text.charCodeAt(0) === 0xFEFF) {
            return { ok: false, reason: 'malformed JUnit XML report: duplicate or unexpected leading BOM' };
        }

        return { ok: true, text };
    }

    if (hadBom) {
        return { ok: false, reason: `malformed JUnit XML report: encoding "${declEnc}" does not match UTF-8 BOM` };
    }

    if (!/^[A-Za-z][A-Za-z0-9._-]*$/.test(declEnc!)) {
        return { ok: false, reason: `malformed JUnit XML report: invalid encoding name "${declEnc}"` };
    }

    if (US_ASCII_ALIASES.has(norm)) {
        for (let i = 0; i < payload.length; i += 1) {
            if (payload[i]! > 0x7F) {
                return { ok: false, reason: `malformed JUnit XML report: non-ASCII byte 0x${payload[i]!.toString(16).toUpperCase()} in "${declEnc}" document` };
            }
        }

        return { ok: true, text: Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).toString('ascii') };
    }

    if (LATIN1_ALIASES.has(norm)) {
        return { ok: true, text: Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).toString('latin1') };
    }

    const iconvName = ICONV_SINGLE_BYTE_MAP.get(norm);

    if (iconvName !== undefined) {
        if (iconvName === 'win1252') {
            for (let i = 0; i < payload.length; i += 1) {
                if (WIN1252_UNDEFINED_BYTES.has(payload[i]!)) {
                    return { ok: false, reason: `malformed JUnit XML report: undefined byte 0x${payload[i]!.toString(16).toUpperCase()} in "${declEnc}"` };
                }
            }
        }

        const buf = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
        const text = iconv.decode(buf, iconvName);

        if (text.includes('\uFFFD')) {
            return { ok: false, reason: `malformed JUnit XML report: unmapped byte sequence in "${declEnc}"` };
        }

        return { ok: true, text };
    }

    return { ok: false, reason: `malformed JUnit XML report: unsupported or invalid encoding "${declEnc}"` };
}

/**
 * Strictly parses an XML 1.0 JUnit document using `saxes` with explicit DOCTYPE/DTD rejection
 * (preventing XXE and entity-expansion attacks by construction).
 */
export function parseStrictXml(rawText: string): { ok: true; root: XmlElement } | { ok: false; reason: string } {
    if (rawText.startsWith('\uFEFF\uFEFF')) {
        return { ok: false, reason: 'malformed JUnit XML report: duplicate leading BOM' };
    }

    const text = rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText;

    if (text.trim() === '') {
        return { ok: false, reason: 'malformed JUnit XML report: empty document' };
    }

    const parser = new SaxesParser({ xmlns: false, position: true });
    let errorReason: string | null = null;
    let root: XmlElement | null = null;
    const stack: XmlElement[] = [];

    const fail = (reason: string): void => {
        if (errorReason === null) errorReason = reason;
    };

    parser.on('error', (err) => {
        fail(`malformed JUnit XML report: ${err.message}`);
    });

    parser.on('doctype', () => {
        fail('malformed JUnit XML report: DOCTYPE/DTD declarations are not permitted in JUnit XML');
    });

    parser.on('xmldecl', (decl) => {
        if (decl.version !== '1.0') {
            fail(`malformed JUnit XML report: unsupported XML version "${decl.version}"`);
        }
    });

    parser.on('opentag', (tag) => {
        if (errorReason !== null) return;

        const attrs: Record<string, string> = {};

        for (const [k, v] of Object.entries(tag.attributes)) {
            attrs[k] = typeof v === 'string' ? v : String(v);
        }

        const node: XmlElement = { tag: tag.name, attrs, children: [], text: '' };

        if (stack.length === 0) {
            if (root !== null) {
                fail('malformed JUnit XML report: multiple root elements');

                return;
            }

            root = node;
        } else {
            stack[stack.length - 1]!.children.push(node);
        }

        stack.push(node);
    });

    parser.on('closetag', () => {
        if (errorReason !== null) return;
        stack.pop();
    });

    parser.on('text', (chunk) => {
        if (errorReason !== null) return;

        if (stack.length > 0) {
            stack[stack.length - 1]!.text += chunk;
        } else if (/[^ \t\r\n]/.test(chunk)) {
            fail('malformed JUnit XML report: unexpected text outside root element');
        }
    });

    parser.on('cdata', (chunk) => {
        if (errorReason !== null) return;

        if (stack.length > 0) {
            stack[stack.length - 1]!.text += chunk;
        } else {
            fail('malformed JUnit XML report: CDATA section outside root element');
        }
    });

    try {
        parser.write(text).close();
    } catch (err) {
        fail(`malformed JUnit XML report: ${(err as Error).message}`);
    }

    if (errorReason !== null) {
        return { ok: false, reason: errorReason };
    }

    if (root === null) {
        return { ok: false, reason: 'malformed JUnit XML report: empty document' };
    }

    return { ok: true, root };
}
