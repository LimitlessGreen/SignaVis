import test from 'node:test';
import assert from 'node:assert/strict';
import { cellText, tsv } from '../src/ui/components/copy-rows.ts';

test('copied rows paste as cells: no formulas, no broken lines, numbers stay numbers', () => {
    assert.equal(cellText('-12.5'), '-12.5');
    assert.equal(cellText('=1+1'), "'=1+1");
    assert.equal(cellText('-x'), "'-x");
    assert.equal(cellText('a\tb\r\nc'), 'a b c');
    assert.equal(tsv(['A', 'B'], [['1', ''], ['x', '2']]), 'A\tB\n1\t\nx\t2');
});
