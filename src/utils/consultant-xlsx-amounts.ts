import type { XlsxNativeRow } from './xlsx-row-evidence';

type Cell = XlsxNativeRow['cells'][number];
type TextCell = Pick<Cell, 'address' | 'value'>;
type LabelledCell = TextCell & { headerAddress: string; header: string };

export type XlsxRoleAmount = LabelledCell & { formula?: string };
export type ConsultantXlsxAmountObservation = {
    documentId: string;
    sheet: string;
    row: number;
    headerRow: number;
    description: TextCell;
    claimId: TextCell | null;
    status: (TextCell & Partial<LabelledCell>) | null;
    unit: LabelledCell | null;
    contractor: XlsxRoleAmount | null;
    contractorQuantity: XlsxRoleAmount | null;
    contractorUnitPrice: XlsxRoleAmount | null;
    supervisor: XlsxRoleAmount | null;
    supervisorQuantity: XlsxRoleAmount | null;
    supervisorUnitPrice: XlsxRoleAmount | null;
    vat: 'unknown';
};

type Workbook = { documentId: string; rows: readonly XlsxNativeRow[] };
type Comparison = {
    observations: ConsultantXlsxAmountObservation[];
    difference: string | null;
    supervisorDifference: { left: ConsultantXlsxAmountObservation; right: ConsultantXlsxAmountObservation; amount: string } | null;
};

function normalized(value: string) {
    return value.normalize('NFKC').replace(/[\p{M}\p{Cf}׳״"'’]/gu, '').toLowerCase().replace(/\s+/gu, ' ').trim();
}

const amountHeaders = {
    contractor: /^(?:בקש(?:ה|ת) הקבלן|סהכ (?:ה)?קבלן|סכום (?:ה)?קבלן|contractor (?:total|request))$/u,
    manager: /^(?:מחיר לפי בדיקת מנהל הפרויקט|סכום לפי בדיקת מנהל הפרויקט|project manager (?:total|reviewed amount))$/u,
    supervision: /^(?:סהכ (?:ה)?פיקוח|סכום (?:ה)?פיקוח|supervision total)$/u,
};
const descriptionHeader = /^(?:ת[יא]א?ור(?: העבודה)?|נושא|work description|description)$/u;
const claimHeader = /^(?:סעיף בטבלה של קבלן|סעיף דרישה|מס(?:פר)?(?: דרישה)?|claim (?:id|no\.?|number))$/u;
const statusHeader = /^(?:סטטוס(?: דרישה)?|מצב(?: דרישה)?|המלצה סופית מנהל הפרויקט|status)$/u;
const unitHeader = /^(?:יח|יחידה|unit)$/u;
const unitPriceHeader = /^(?:מחיר יחידה|unit price)$/u;
const quantityHeaders = {
    contractor: /^(?:כמות(?: (?:כבל|ה?קבלן))?|(?:contractor )?quantity)$/u,
    supervisor: /^(?:כמות(?: ה?פיקוח)?|(?:supervision )?quantity)$/u,
};
const printedStatus = /^(?:אושר *[/–-] *שולם|(?:לא )?(?:אושר(?:ה)?|מאושר(?:ת)?|שולם)|נדחה|בטיפול|approved|paid|not approved|pending)$/u;
const column = (cell: Cell) => cell.address.replace(/\d+$/u, '');
const columnIndex = (cell: Cell) => [...column(cell)].reduce((index, letter) => index * 26 + letter.charCodeAt(0) - 64, 0);

function headerCell(row: XlsxNativeRow, pattern: RegExp) {
    const matches = row.cells.filter(cell => cell.kind === 'text' && !cell.formula && pattern.test(normalized(cell.value)));
    return matches.length === 1 ? matches[0] : undefined;
}

function tableHeader(row: XlsxNativeRow) {
    const description = headerCell(row, descriptionHeader);
    const claimId = headerCell(row, claimHeader);
    if (!description || !claimId) return null;
    const contractor = headerCell(row, amountHeaders.contractor);
    const manager = headerCell(row, amountHeaders.manager);
    const supervision = headerCell(row, amountHeaders.supervision);
    return { row, description, claimId, contractor, supervisor: manager && supervision ? undefined : manager || supervision,
        unit: headerCell(row, unitHeader), status: headerCell(row, statusHeader) };
}

function projectText(value: string) {
    return normalized(value).replace(/[\p{Pd}\u2212]/gu, '-').replace(/\s*-\s*/gu, '-');
}

const actions = [
    /(?:פירוק|פרוק|להסיר|הריס[הת]|dismantl|demolit)/u,
    /(?:התקנ[הת]|להתקין|הרכב[הת]|install)/u,
    /(?:תיקון|לתקן|repair)/u,
    /(?:אספק[הת]|לספק|supply)/u,
    /(?:הקמ[הת]|בניית|construct)/u,
];
const genericWords = new Set(['עבודה', 'עבודות', 'משטחי', 'כביש', 'road', 'חתך', 'חתכים', 'מקטע', 'קטע',
    'מספר', 'totals', 'works', 'amounts']);
function workWords(value: string) {
    const words = value.match(/\p{L}{3,}/gu) || [];
    return new Set(words.map(word => {
        if (/^[והבלמ]?(?:גידור|גדרות|הגידור|הגדר|גדר)$/u.test(word)) return 'גדר';
        const stripped = word.replace(/^[והבלמ](?=[א-ת]{3})/u, '');
        return genericWords.has(stripped) ? stripped : word;
    }).filter(word => !genericWords.has(word) && !actions.some(pattern => pattern.test(word))));
}

function matchesWork(description: string, claimId: string | undefined, question: string) {
    const detail = projectText(description);
    const requestedClaims = [...question.matchAll(/(?:דריש[הת](?: תשלום)?(?: מס(?:פר)?)?|claim(?: no\.?| number)?|требовани[ея])\s*(?:№|#)?\s*(\d+)(?![\d.,])/gu)];
    if (requestedClaims.length && !requestedClaims.some(match => match[1] === claimId)) return false;
    const requestedRoads = [...question.matchAll(/(?:כביש|road|дорог[аеиу])\s*(?:מס(?:פר)?\s*)?(?:№|#)?\s*(\d+)(?!\d)/gu)];
    const roads = [...detail.matchAll(/(?:כביש|road|дорог[аеиу])\s*(?:מס(?:פר)?\s*)?(?:№|#)?\s*(\d+)(?!\d)/gu)];
    if (requestedRoads.length && !requestedRoads.every(requested => roads.some(road => road[1] === requested[1]))) return false;
    const requestedSections = [...question.matchAll(/(?:חתכים|מקטע|sections?)\s*(\d+)\s*(?:-|עד|to)\s*(\d+)/gu)];
    const sections = [...detail.matchAll(/(?:חתכים|מקטע|sections?)\s*(\d+)\s*(?:-|עד|to)\s*(\d+)/gu)];
    if (requestedSections.length && !requestedSections.every(requested => sections.some(section => section[1] === requested[1]
        && section[2] === requested[2]))) return false;
    const subject = detail.split(/(?:\broad\b|כביש|дорог[аеиу])/u)[0];
    const requestedActions = actions.filter(pattern => pattern.test(question));
    const action = actions.filter(pattern => pattern.test(subject)).sort((left, right) => subject.search(left) - subject.search(right))[0];
    if (requestedActions.length && (!action || !requestedActions.includes(action))) return false;
    const words = workWords(subject);
    const queryWords = workWords(question);
    const overlap = [...words].filter(word => queryWords.has(word) || queryWords.has('ה' + word) || queryWords.has('ל' + word)
        || (word.startsWith('ה') && queryWords.has(word.slice(1))));
    return overlap.length >= (requestedClaims.length || requestedRoads.length || requestedActions.length ? 1 : 2);
}

const zero = BigInt(0);
const hundred = BigInt(100);
const maxMinorUnits = BigInt(Number.MAX_SAFE_INTEGER);

/** Convert the native decimal lexeme to minor units, including cached formula values in exponent notation. */
function cents(value: string) {
    if (value.length > 64) return null;
    const parsed = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/iu.exec(value);
    if (!parsed) return null;
    const [, sign, whole, fraction = '', exponent = '0'] = parsed;
    const shift = Number(exponent) + 2 - fraction.length;
    const digits = BigInt(whole + fraction);
    if (digits === zero || shift < -64) return zero;
    // More than 16 digits of minor units are already outside the supported range.
    if (shift > 15) return null;
    const scale = BigInt(10) ** BigInt(Math.abs(shift));
    const rounded = shift < 0 ? (digits + scale / BigInt(2)) / scale : digits * scale;
    return rounded > maxMinorUnits ? null : sign ? -rounded : rounded;
}

function formatCents(value: bigint) {
    const positive = value < zero ? -value : value;
    return (value < zero ? '-' : '') + (positive / hundred).toString() + '.' + (positive % hundred).toString().padStart(2, '0');
}

function observe(documentId: string, row: XlsxNativeRow, header: NonNullable<ReturnType<typeof tableHeader>>, question: string): ConsultantXlsxAmountObservation | null {
    const cells = new Map(row.cells.map(cell => [column(cell), cell]));
    const description = cells.get(column(header.description));
    const id = cells.get(column(header.claimId));
    const claimId = id && /^\d+$/u.test(id.value) && !id.formula ? { address: id.address, value: id.value } : null;
    if (description?.kind !== 'text' || description.formula || !matchesWork(description.value, claimId?.value, question)) return null;
    const label = (cell: Cell, head: Cell) => ({ address: cell.address, value: cell.value, headerAddress: head.address, header: head.value });
    const amount = (head?: Cell): XlsxRoleAmount | null => {
        const cell = head && cells.get(column(head));
        if (!head || cell?.kind !== 'number' || cents(cell.value) === null) return null;
        return { ...label(cell, head), ...(cell.formula ? { formula: cell.formula } : {}) };
    };
    const contractor = amount(header.contractor);
    const supervisor = amount(header.supervisor);
    if (!contractor && !supervisor) return null;
    const unit = header.unit && cells.get(column(header.unit));
    const labelledStatus = header.status && cells.get(column(header.status));
    const occupied = new Set(header.row.cells.filter(cell => cell.value.trim()).map(column));
    const unlabelled = row.cells.filter(cell => cell.kind === 'text' && !cell.formula && !occupied.has(column(cell))
        && printedStatus.test(normalized(cell.value)));
    const status = header.status && labelledStatus?.kind === 'text' && !labelledStatus.formula
        ? label(labelledStatus, header.status)
        : unlabelled.length === 1 ? { address: unlabelled[0].address, value: unlabelled[0].value } : null;
    // Give a generic unit price its printed role only inside a contiguous quantity / unit price / total group.
    function breakdown(head: Cell | undefined, quantityHeader: RegExp) {
        if (!head) return { quantity: null, unitPrice: null };
        const endsAt = columnIndex(head);
        const quantity = header.row.cells.find(cell => columnIndex(cell) === endsAt - 2
            && cell.kind === 'text' && !cell.formula && quantityHeader.test(normalized(cell.value)));
        const price = header.row.cells.find(cell => columnIndex(cell) === endsAt - 1
            && cell.kind === 'text' && !cell.formula && unitPriceHeader.test(normalized(cell.value)));
        return { quantity: price ? amount(quantity) : null, unitPrice: quantity ? amount(price) : null };
    }
    const contractorBreakdown = breakdown(header.contractor, quantityHeaders.contractor);
    const supervisorBreakdown = breakdown(header.supervisor, quantityHeaders.supervisor);
    return {
        documentId, sheet: row.sheet, row: row.row, headerRow: header.row.row,
        description: { address: description.address, value: description.value }, claimId, status,
        unit: header.unit && unit?.kind === 'text' && !unit.formula ? label(unit, header.unit) : null,
        contractor, contractorQuantity: contractorBreakdown.quantity, contractorUnitPrice: contractorBreakdown.unitPrice,
        supervisor, supervisorQuantity: supervisorBreakdown.quantity, supervisorUnitPrice: supervisorBreakdown.unitPrice,
        vat: 'unknown',
    };
}

/** Select source observations, leaving any approval, currency tax basis and contractual entitlement to separate evidence. */
export function selectConsultantXlsxAmounts(workbooks: readonly Workbook[], question: string): Comparison {
    const topic = projectText(question);
    const observations: ConsultantXlsxAmountObservation[] = [];
    for (const workbook of workbooks) {
        const tables = new Map<string, NonNullable<ReturnType<typeof tableHeader>>>();
        for (const row of [...workbook.rows].sort((left, right) => left.row - right.row)) {
            const header = tableHeader(row);
            if (header) {
                tables.set(row.sheet, header);
                continue;
            }
            const current = tables.get(row.sheet);
            const observation = current && observe(workbook.documentId, row, current, topic);
            if (observation) observations.push(observation);
        }
    }
    const identities = new Set(observations.map(item => JSON.stringify([item.claimId?.value, projectText(item.description.value)])));
    if (identities.size !== 1) return { observations: [], difference: null, supervisorDifference: null };

    const amounts = observations.map(entry => ({
        entry, contractor: entry.contractor && cents(entry.contractor.value), supervisor: entry.supervisor && cents(entry.supervisor.value),
    }));
    const [first, second] = amounts;
    const matchedPair = amounts.length === 2 && first.entry.documentId !== second.entry.documentId
        && !!first.entry.claimId && first.contractor !== null && first.contractor === second.contractor
        && first.supervisor !== null && second.supervisor !== null && first.entry.supervisor && second.entry.supervisor
        && amountHeaders.manager.test(normalized(first.entry.supervisor.header)) !== amountHeaders.manager.test(normalized(second.entry.supervisor.header));
    const difference = (amounts.length === 1 || (matchedPair && first.supervisor === second.supervisor))
        && first.contractor !== null && first.supervisor !== null ? formatCents(first.contractor - first.supervisor) : null;
    let supervisorDifference: Comparison['supervisorDifference'] = null;
    if (matchedPair && first.supervisor !== null && second.supervisor !== null && first.supervisor !== second.supervisor) {
        const [left, right] = first.supervisor < second.supervisor ? [first, second] : [second, first];
        const difference = first.supervisor - second.supervisor;
        supervisorDifference = { left: left.entry, right: right.entry, amount: formatCents(difference < zero ? -difference : difference) };
    }
    return { observations, difference, supervisorDifference };
}
