import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

describe('verifier fixture', () => {
    it('passes deterministic arithmetic assertion', () => {
        assert.equal(2 + 2, 4);
    });

    it('detects adverse assertion failure when LAD_FAIL_CASE=1', () => {
        if (process.env['LAD_FAIL_CASE'] === '1') {
            assert.equal(1, 2, 'forced adverse assertion failure');
        }
        assert.equal(1, 1);
    });
});
