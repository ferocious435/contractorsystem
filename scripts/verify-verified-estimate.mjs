import assert from 'node:assert/strict';
import test from 'node:test';

import { calculateVerifiedEstimate } from '../src/utils/verified-estimate.ts';

const header = ['סה"כ', 'כמות', 'הנחה חוזית', 'מחיר', 'יח', 'תאור', 'סעיף', 'מחירון'];
const first = ['1,200.00', '3', '400.00', '500.00', "יח'", 'עבודה א', '01.02.0003', 'א'];
const second = ['75.00', '2.5', '30.00', '30.00', 'מטר', 'עבודה ב', '02.003.0004', 'ב'];
const third = ['12.50', '1', '12.50', '15.00', 'מטר', 'עבודה ג', '03.04.0005', 'א'];
const total = (amount = '1,287.50', label = 'סה"כ לתשלום בסיס') => [amount, label, '', '', '', '', '', ''];
const indexed = (cells) => cells.map((row, index) => ({ index: index + 4, cells: row }));

test('applies the verified post-discount rate and confirms the exact printed total', () => {
    const result = calculateVerifiedEstimate(indexed([header, first, second, third, total()]));
    assert.deepEqual(result, {
        rows: [
            { index: 5, itemCode: '01.02.0003', description: 'עבודה א', unit: 'pcs', quantity: 3, unitPrice: 400, lineTotal: 1200 },
            { index: 6, itemCode: '02.003.0004', description: 'עבודה ב', unit: 'm', quantity: 2.5, unitPrice: 30, lineTotal: 75 },
            { index: 7, itemCode: '03.04.0005', description: 'עבודה ג', unit: 'm', quantity: 1, unitPrice: 12.5, lineTotal: 12.5 },
        ],
        subtotal: 1287.5,
        complete: true,
        totalRowIndex: 8,
        headerIndex: 4,
        vatBasis: null,
    });
});

test('supports a single unambiguous price column without a discount', () => {
    const input = indexed([header, first, total('1,200.00')]);
    input.forEach(row => { row.cells = row.cells.filter((_, index) => index !== 3); });
    input[0].cells[2] = 'מחיר יחידה';
    assert.equal(calculateVerifiedEstimate(input).complete, true);
});

test('allows a line wrap inside code digits while preserving the item identity', () => {
    const wrapped = first.map((cell, index) => index === 6 ? '01.02.00\r\n  03' : cell);
    const result = calculateVerifiedEstimate(indexed([header, wrapped, total('1,200.00')]));
    assert.equal(result.rows[0].itemCode, '01.02.0003');
    assert.equal(result.complete, true);
    for (const ambiguous of ['01.02.00 03', '01.02.\n0003', '01.02.0003\n04.05.0006']) {
        const badCode = first.map((cell, index) => index === 6 ? ambiguous : cell);
        assert.equal(calculateVerifiedEstimate(indexed([header, badCode, total('1,200.00')])), null);
    }
});

test('returns null for competing columns or competing headers', () => {
    const duplicatePrice = [...header];
    duplicatePrice[7] = 'מחיר יחידה';
    assert.equal(calculateVerifiedEstimate(indexed([duplicatePrice, first, total('1,200.00')])), null);
    assert.equal(calculateVerifiedEstimate(indexed([header, first, header, third, total()])), null);
});

test('returns only the verified subtotal when a line is unavailable', () => {
    const result = calculateVerifiedEstimate(indexed([header, first, null, total('1,200.00')]));
    assert.deepEqual(result.rows.map(row => row.index), [5]);
    assert.equal(result.subtotal, 1200);
    assert.equal(result.complete, false);
});

test('does not infer completeness across a skipped source row', () => {
    const input = indexed([header, first, total('1,200.00')]);
    input[2].index += 1;
    const result = calculateVerifiedEstimate(input);
    assert.equal(result.subtotal, 1200);
    assert.equal(result.complete, false);
});

test('omits a line with an unreadable amount, invalid amount or inconsistent multiplication', () => {
    for (const amount of ['', '1,199.99', '1,20,0.00', '1,200.000', '₪ 1,200.00']) {
        const badAmount = [amount, ...first.slice(1)];
        const result = calculateVerifiedEstimate(indexed([header, badAmount, second, total('75.00')]));
        assert.deepEqual(result.rows.map(row => row.index), [6], amount);
        assert.equal(result.subtotal, 75, amount);
        assert.equal(result.complete, false, amount);
    }
});

test('does not accept a percentage as a monetary rate even when its digits match the printed sum', () => {
    const percent = ['60.00', '3', '20%', '500.00', "יח'", 'עבודה א', '01.02.0003', 'א'];
    assert.equal(calculateVerifiedEstimate(indexed([header, percent, total('60.00')])), null);
    const columns = [...header];
    columns[2] = 'הנחה חוזית (%)';
    const digitsOnlyPercent = percent.map((cell, index) => index === 2 ? '20' : cell);
    assert.equal(calculateVerifiedEstimate(indexed([columns, digitsOnlyPercent, total('60.00')])), null);
});

test('omits duplicated item codes rather than choosing one or summing both', () => {
    const wrappedDuplicate = first.map((cell, index) => index === 6 ? '01.02.0\n003' : cell);
    const result = calculateVerifiedEstimate(indexed([header, first, wrappedDuplicate, second, total('75.00')]));
    assert.deepEqual(result.rows.map(row => row.index), [7]);
    assert.equal(result.subtotal, 75);
    assert.equal(result.complete, false);
});

test('requires the printed total to match and terminate the table', () => {
    for (const rows of [
        [header, first],
        [header, first, total('1,200.01')],
        [header, first, total('1,200.00'), null],
        [header, first, total('1,200.00', 'סה"כ ביניים')],
    ]) {
        const result = calculateVerifiedEstimate(indexed(rows));
        assert.equal(result.subtotal, 1200);
        assert.equal(result.complete, false);
    }
});

test('adds integer cents and rounds exact half-cent products up', () => {
    const halfCent = ['1.01', '1.005', '1.00', '1.00', 'יח', 'עבודה א', '01.02.0003', 'א'];
    const tenCents = ['0.10', '1', '0.10', '0.10', 'יח', 'עבודה ב', '02.03.0004', 'א'];
    const result = calculateVerifiedEstimate(indexed([header, halfCent, tenCents, total('1.11')]));
    assert.equal(result.complete, true);
    assert.equal(result.subtotal, 1.11);
});

test('uses explicit consistent VAT labels and leaves missing or conflicting bases unresolved', () => {
    const excluded = [...header];
    excluded[0] = 'סה"כ לפני מע"מ';
    assert.equal(calculateVerifiedEstimate(indexed([excluded, first, total('1,200.00')])).vatBasis, 'EXCL');
    assert.equal(calculateVerifiedEstimate(indexed([header, first, total('1,200.00', 'סה"כ כולל מע״מ')])).vatBasis, 'INCL');
    assert.equal(calculateVerifiedEstimate(indexed([excluded, first, total('1,200.00', 'סה"כ כולל מע״מ')])).vatBasis, null);
    assert.equal(calculateVerifiedEstimate(indexed([header, first, total('1,200.00', 'סה"כ לא כולל מע״מ')])).vatBasis, 'EXCL');
    const vatInDescription = first.map((cell, index) => index === 5 ? 'עבודה א כולל מע״מ' : cell);
    assert.equal(calculateVerifiedEstimate(indexed([header, vatInDescription, total('1,200.00')])).vatBasis, null);
});
const stagedHeader = ['סה"כ', 'תוספת רווח קבלני', 'מחיר יחידה לאחר הנחה', 'אחוז הנחה(עפ"י החוזה)', 'סה"כ',
    'מחיר יחידה', 'כמות חוזה', 'יחידה', 'תיאור עבודה', 'תאור סעיפים', "מס' סעיף", 'חוזה / מחירון', "מס'"];
const stagedRow = ['₪ 15,192.58', '12.00%', '₪ 13,564.80', '-20.00%', '₪ 16,956.00', '₪ 15.70',
    '1,080.00', 'מ"ר', 'עבור פירוק הכוורת', 'פירוק משטחי כוורת קיימת', '51.01.1110', 'נת"י 12/24', '1'];
const stagedFooter = ['₪ 15,192.58', 'סה"כ להצעת מחיר:'];

test('checks both printed totals, a contractual discount and a contractor markup', () => {
    for (const rows of [[stagedHeader, stagedRow, stagedFooter], [stagedHeader, stagedRow, stagedFooter].map(row => row.toReversed())]) {
        const result = calculateVerifiedEstimate(indexed(rows));
        assert.ok(result);
        assert.deepEqual(result.rows[0], { index: 5, itemCode: '51.01.1110', description: 'פירוק משטחי כוורת קיימת',
            unit: 'm2', quantity: 1080, unitPrice: 15.70, lineTotal: 15192.58,
            adjustment: { baseTotal: 16956, discountPercent: 20, discountedTotal: 13564.80, markupPercent: 12 } });
        assert.equal(result.subtotal, 15192.58);
        assert.equal(result.complete, true);
        assert.equal(result.vatBasis, null);
    }
});

test('shows the proven part and rejects inconsistent adjustment values without assuming VAT', () => {
    const unknown = [stagedHeader, null, stagedRow, stagedFooter];
    assert.equal(calculateVerifiedEstimate(indexed(unknown)).subtotal, 15192.58);
    assert.equal(calculateVerifiedEstimate(indexed(unknown)).complete, false);
    for (const [column, value] of [[0, '₪ 15,192.57'], [1, '-12%'], [2, '₪ 13,564.81'], [3, '20.00%'], [4, '₪ 16,955.99']]) {
        assert.equal(calculateVerifiedEstimate(indexed([stagedHeader, stagedRow.with(column, value), stagedFooter])), null);
    }
});
