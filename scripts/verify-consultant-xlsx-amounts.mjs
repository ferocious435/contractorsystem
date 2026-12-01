import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';

const moduleUrl = new URL('../src/utils/consultant-xlsx-amounts.ts', import.meta.url);
const { selectConsultantXlsxAmounts: select } = existsSync(moduleUrl)
    ? await import(moduleUrl.href)
    : { selectConsultantXlsxAmounts: () => ({ observations: [], difference: null, supervisorDifference: null }) };

const manager = 'סיכום';
const monitoring = 'מעקב';
const fence = 'התקנת גדר כביש 2 חתכים 2000 עד 2030';
const demolition = 'פירוק משטחי כוורת קיימת בכל עובי שהוא במילוי בטון\nכביש 2 חתכים 2021-2030';
const fenceQuestion = 'מה ידוע מהמסמכים על תחשיב הגידור בסך 17,640 ש״ח ועל הסטטוס של דרישה מספר 7 בכביש 2? בדוק את הטבלה ואת מסמכי המקור.';
const roadQuestion = 'בדוק את דרישה מספר 15 לפירוק כוורת בכביש 2. השווה בין ההצעה לטבלאות המעקב. מה כל מקור אומר על הכמות, המחיר, הסכום ועל הסטטוס של האישור והתשלום?';

function row(sheet, index, values) {
    return { sheet, row: index, cells: Object.entries(values).map(([column, cell]) => {
        const data = typeof cell === 'string' ? { value: cell, kind: 'text' } : cell;
        return { address: column + index, ...data };
    }) };
}
const numeric = (value, formula) => ({ kind: 'number', value: String(value), formula });
const managerHeading = row(manager, 6, {
    A: 'סעיף בטבלה של קבלן', B: 'סעיף', C: 'נושא ', D: 'מחיר לפי בדיקת מנהל הפרויקט',
    E: 'בקשת הקבלן ', F: 'המלצה סופית מנהל הפרויקט ', H: 'המחיר המומלץ עי מזמין העבודה', I: 'הסבר', J: 'פער',
});
const monitoringHeading = row(monitoring, 6, {
    A: "מס'", B: 'תאור העבודה', C: "יח'", D: 'כמות כבל', E: 'מחיר יחידה', F: 'סה"כ קבלן',
    G: 'כמות פיקוח', H: 'מחיר יחידה', I: 'סה"כ פיקוח', J: 'מידת סיכון למזמין', L: 'הערות',
});
const managerFence = row(manager, 34, {
    A: numeric(7), C: fence, D: numeric(29653.48), E: numeric('81043.839999999997'),
    F: 'אושר/שולם', J: numeric(51390.36, '=+E34-D34'),
});
const managerRoad = row(manager, 37, {
    A: numeric(15), C: demolition, D: numeric(15192.58), E: numeric(15192.58), F: 'אושר/שולם',
    J: numeric(0, '=+E37-D37'),
});
const monitoringFence = row(monitoring, 12, {
    A: numeric(7), B: fence, C: 'קומפלט', D: numeric(1), E: numeric('81043.839999999997', '=63403.84+17640'),
    F: numeric('81043.839999999997', '=E12*D12'), G: numeric(1), H: numeric(29653.48),
    I: numeric(29653.48, '=+G12*H12'), J: numeric(0), K: 'אושר',
});
const monitoringRoad = row(monitoring, 20, {
    A: numeric(15), B: demolition, C: 'מ"ר ', D: numeric(1080), E: numeric('14.067200000000001', '=(15.7*0.8)*1.12'),
    F: numeric('15192.576000000001', '=D20*E20'), G: numeric(1080), H: numeric(14.07),
    I: numeric('15195.6', '=+G20*H20'), J: numeric(0), K: 'מאושר',
});
const sources = [
    { documentId: 'review', rows: [managerHeading, managerFence, managerRoad] },
    { documentId: 'tracking', rows: [monitoringHeading, monitoringFence, monitoringRoad] },
];

test('binds each printed amount and status to the same selected work row and its own header', () => {
    const result = select(sources, fenceQuestion);
    assert.deepEqual(result.observations.map(item => [item.documentId, item.sheet, item.row, item.headerRow]), [
        ['review', manager, 34, 6], ['tracking', monitoring, 12, 6],
    ]);
    const [review, tracking] = result.observations;
    assert.deepEqual(review.claimId, { address: 'A34', value: '7' });
    assert.deepEqual(review.description, { address: 'C34', value: fence });
    assert.deepEqual(review.contractor, {
        address: 'E34', value: '81043.839999999997', headerAddress: 'E6', header: 'בקשת הקבלן ',
    });
    assert.deepEqual(review.supervisor, {
        address: 'D34', value: '29653.48', headerAddress: 'D6', header: 'מחיר לפי בדיקת מנהל הפרויקט',
    });
    assert.deepEqual(review.status, {
        address: 'F34', value: 'אושר/שולם', headerAddress: 'F6', header: 'המלצה סופית מנהל הפרויקט ',
    });
    assert.deepEqual(tracking.status, { address: 'K12', value: 'אושר' });
    assert.equal(tracking.contractorUnitPrice.formula, '=63403.84+17640');
    assert.ok(result.observations.every(item => item.vat === 'unknown'));
    assert.equal(result.difference, '51390.36');
    assert.equal(result.supervisorDifference, null);
});

test('compares the project manager and supervisory totals from separate books at monetary precision', () => {
    const result = select(sources, roadQuestion);
    const [review, tracking] = result.observations;
    assert.equal(review.supervisor.value, '15192.58');
    assert.deepEqual(tracking.supervisor, {
        address: 'I20', value: '15195.6', headerAddress: 'I6', header: 'סה"כ פיקוח', formula: '=+G20*H20',
    });
    assert.equal(tracking.contractor.value, '15192.576000000001');
    assert.equal(tracking.contractorQuantity.value, '1080');
    assert.equal(tracking.contractorUnitPrice.value, '14.067200000000001');
    assert.equal(tracking.supervisorQuantity.value, '1080');
    assert.equal(tracking.supervisorUnitPrice.value, '14.07');
    assert.deepEqual(tracking.unit, { address: 'C20', value: 'מ"ר ', headerAddress: 'C6', header: "יח'" });
    assert.equal(tracking.status.value, 'מאושר');
    assert.equal(result.difference, null);
    assert.deepEqual(result.supervisorDifference, { left: review, right: tracking, amount: '3.02' });
});

test('identifies a concise comparison and declines one without an identified work', () => {
    assert.equal(select(sources, 'השווה סכומים של פירוק כוורת בכביש 2').supervisorDifference.amount, '3.02');
    assert.deepEqual(select(sources, 'השווה סכומים בטבלאות').observations, []);
    assert.deepEqual(select(sources, 'השווה סכומים של תיקון גדר בדרישה 7 בכביש 2').observations, []);
    assert.deepEqual(select(sources, 'השווה סכומים בדרישה 7 להרכבת משאבה בכביש 2').observations, []);
});

test('drops a reused claim number for another work or road instead of comparing its sums', () => {
    const unrelated = row(monitoring, 14, { A: numeric(7), B: 'פירוק תמרורים כביש 2', F: numeric(200), I: numeric(100) });
    const wrongSite = row(monitoring, 15, { A: numeric(7), B: 'התקנת גדר כביש 8 חתכים 2000 עד 2030', F: numeric(200), I: numeric(100) });
    const input = [sources[0], { ...sources[1], rows: [...sources[1].rows, unrelated, wrongSite] }];
    assert.deepEqual(select(input, fenceQuestion).observations.map(item => item.row), [34, 12]);
});

test('keeps same-role versions separate and withholds comparisons with a conflicting baseline', () => {
    const revised = row(monitoring, 20, { A: numeric(15), B: demolition, F: numeric(15300), I: numeric(15200) });
    const revision = { documentId: 'other-version', rows: [monitoringHeading, revised] };
    assert.equal(select([...sources, revision], roadQuestion).observations.length, 3);
    assert.equal(select([...sources, revision], roadQuestion).supervisorDifference, null);
    assert.equal(select([sources[0], revision], roadQuestion).supervisorDifference, null);
    assert.equal(select([sources[1], revision], roadQuestion).supervisorDifference, null);
});

test('never assigns finance roles to blank headers or pulls values from an adjacent or earlier table', () => {
    const header = row(monitoring, 18, { A: "מס'", B: 'תאור העבודה', F: 'סה"כ קבלן', K: 'הערות' });
    const body = row(monitoring, 20, {
        A: numeric(15), B: demolition, F: numeric(100), I: numeric(200), K: 'כולל מע"מ',
    });
    const lateRow = row(monitoring, 19, { F: numeric(45), I: numeric(91), K: 'מאושר' });
    const result = select([{ documentId: 'partial', rows: [monitoringHeading, header, lateRow, body] }], roadQuestion);
    const [entry] = result.observations;
    assert.equal(entry.headerRow, 18);
    assert.equal(entry.contractor.value, '100');
    assert.equal(entry.supervisor, null);
    assert.equal(entry.status, null);
    assert.equal(entry.vat, 'unknown');
    assert.equal(result.difference, null);
    assert.deepEqual(select([{ documentId: 'unlabelled', rows: [body] }], roadQuestion).observations, []);
});

test('rounds decimal ties before subtraction without a floating-point error', () => {
    const entry = row(monitoring, 20, {
        A: numeric(15), B: demolition, F: numeric('1.005'), I: numeric('9.95e-1'),
    });
    const result = select([{ documentId: 'precision', rows: [monitoringHeading, entry] }], roadQuestion);
    assert.equal(result.difference, '0.01');
});

test('an exponent attached to a zero cached amount keeps that amount zero', () => {
    const entry = row(monitoring, 20, {
        A: numeric(15), B: demolition, F: numeric('0e1000000000000000'), I: numeric('1.25'),
    });
    const result = select([{ documentId: 'precision', rows: [monitoringHeading, entry] }], roadQuestion);
    assert.equal(result.difference, '-1.25');
});

test('a finite spreadsheet value above the safe range of minor units is not a compared total', () => {
    const entry = row(monitoring, 20, {
        A: numeric(15), B: demolition, F: numeric('9.007199254741e13'), I: numeric('1.25'),
    });
    const result = select([{ documentId: 'precision', rows: [monitoringHeading, entry] }], roadQuestion);
    assert.equal(result.observations[0].contractor, null);
    assert.equal(result.observations[0].supervisor.value, '1.25');
    assert.equal(result.difference, null);
});

test('conflicting adjacent quantity and total roles leave the quantity and unit price unresolved', () => {
    const header = { ...monitoringHeading, cells: monitoringHeading.cells.map(cell => cell.address === 'G6'
        ? { ...cell, value: 'כמות קבלן' } : cell) };
    const [entry] = select([{ documentId: 'conflict', rows: [header, monitoringRoad] }], roadQuestion).observations;
    assert.equal(entry.supervisor.value, '15195.6');
    assert.equal(entry.supervisorQuantity, null);
    assert.equal(entry.supervisorUnitPrice, null);
});
