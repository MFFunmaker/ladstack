import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decodeXmlBytes, parseJUnitReport } from '../src/checks.ts';

function encodeUtf16(text: string, bigEndian: boolean): Uint8Array {
    const out = new Uint8Array(text.length * 2);

    for (let i = 0; i < text.length; i += 1) {
        const code = text.charCodeAt(i);

        if (bigEndian) {
            out[i * 2] = (code >> 8) & 0xFF;
            out[i * 2 + 1] = code & 0xFF;
        } else {
            out[i * 2] = code & 0xFF;
            out[i * 2 + 1] = (code >> 8) & 0xFF;
        }
    }

    return out;
}

describe('saxes + iconv-lite hardened JUnit XML parser', () => {
    const sampleFail = '<testsuite tests="1" failures="1"><testcase classname="audit" name="[R-17] holds"><failure type="AssertionError" message="café">expected zero</failure></testcase></testsuite>';

    it('rejects duplicate leading BOMs across UTF-8, UTF-16LE, and UTF-16BE (AU-13)', () => {
        const utf8Double = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF, 0xEF, 0xBB, 0xBF]), Buffer.from(sampleFail, 'utf8')]);
        const utf16leDouble = Buffer.concat([Buffer.from([0xFF, 0xFE, 0xFF, 0xFE]), encodeUtf16(sampleFail, false)]);
        const utf16beDouble = Buffer.concat([Buffer.from([0xFE, 0xFF, 0xFE, 0xFF]), encodeUtf16(sampleFail, true)]);

        for (const [label, bytes] of [
            ['UTF-8 double BOM', utf8Double],
            ['UTF-16LE double BOM', utf16leDouble],
            ['UTF-16BE double BOM', utf16beDouble],
        ] as const) {
            assert.equal(decodeXmlBytes(bytes).ok, false, `${label}: decodeXmlBytes must reject duplicate BOM`);
            assert.equal(parseJUnitReport(bytes).valid, false, `${label}: parseJUnitReport must reject duplicate BOM`);
        }

        assert.equal(parseJUnitReport(`\uFEFF\uFEFF${sampleFail}`).valid, false, 'string double BOM must be rejected');
    });

    it('rejects DOCTYPE/DTD declarations unconditionally while parsing valid XML 1.0 JUnit reports cleanly', () => {
        assert.equal(parseJUnitReport(`<!DOCTYPE testsuite>${sampleFail}`).valid, false);
        assert.equal(parseJUnitReport(`<!DOCTYPE testsuite [<!ENTITY x "1">]>${sampleFail}`).valid, false);
        assert.equal(parseJUnitReport(sampleFail).valid, true);
        assert.equal(parseJUnitReport(encodeUtf16(` \t\r\n${sampleFail}`, false)).valid, true);
        assert.equal(parseJUnitReport(encodeUtf16(` \t\r\n${sampleFail}`, true)).valid, true);
    });

    it('supports legacy single-byte aliases (mac_roman, Latin-1, ISO8859-15, IBM866) and guards against prototype-inherited encoding names (AU-13)', () => {
        for (const enc of ['mac_roman', 'Latin-1', 'ISO8859-15', 'IBM866']) {
            const xml = `<?xml version="1.0" encoding="${enc}"?><testsuite tests="1" failures="0"><testcase classname="legacy" name="ok"/></testsuite>`;
            const decoded = decodeXmlBytes(Buffer.from(xml, 'ascii'));

            assert.equal(decoded.ok, true, `encoding ${enc} must decode cleanly`);
            assert.equal(parseJUnitReport(Buffer.from(xml, 'ascii')).valid, true, `encoding ${enc} must parse validly`);
        }

        // Prototype properties must NEVER reach iconv.decode or throw.
        for (const badEnc of ['constructor', 'toString', 'valueOf', '__proto__']) {
            const xml = `<?xml version="1.0" encoding="${badEnc}"?><testsuite tests="1" failures="0"><testcase classname="x" name="y"/></testsuite>`;
            const decoded = decodeXmlBytes(Buffer.from(xml, 'ascii'));

            assert.equal(decoded.ok, false, `prototype key "${badEnc}" must fail closed without throwing`);
        }
    });
});
