const { expect } = require('chai');
const ingest = require('../lib/ingest');
const pkg = require('../package.json');

describe('User-Agent', () => {
    it('is monitorio-node/<version> (node/<version>; <os>/<arch>)', () => {
        const version = pkg.version.replace(/\./g, '\\.');
        expect(ingest.USER_AGENT).to.match(new RegExp('^monitorio-node/' + version + ' \\((node|bun)/[^;]+; [a-z0-9]+/[A-Za-z0-9_]+\\)$'));
    });
});
