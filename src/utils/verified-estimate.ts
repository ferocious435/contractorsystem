import { normalizeWorkChangeUnit } from './printed-boq-rows.ts';

export type EstimateTableRow = { index: number; cells: string[] | null };

type EstimateLine = {
    index: number;
    itemCode: string;
    description: string;
    unit: string;
    quantity: number;
    unitPrice: number;
    lineTotal: number;
};

type VatBasis = 'EXCL' | 'INCL';

export type VerifiedEstimate = {
    rows: EstimateLine[];
    subtotal: number;
    complete: boolean;
    totalRowIndex: number | null;
    headerIndex: number;
    vatBasis: VatBasis | null;
};

const aliases = {
    item: ['סעיף', 'מס סעיף', 'מספר סעיף', 'קוד סעיף'],
    description: ['תאור', 'תיאור', 'תאור העבודה', 'תיאור העבודה'],
    unit: ['יח', 'יחידה', 'יחידות', 'יחידת מידה', 'יח מידה'],
    quantity: ['כמות'],
    total: ['סהכ', 'סך הכל', 'סכום', 'סכום כולל', 'סהכ בשח'],
    basePrice: ['מחיר', 'מחיר יחידה', 'מחיר ליחידה', 'מחיר לפני הנחה'],
    netPrice: ['מחיר לאחר הנחה', 'מחיר אחרי הנחה', 'מחיר יחידה לאחר הנחה', 'מחיר ליחידה לאחר הנחה'],
    discount: ['הנחה חוזית'],
};
const footerLabels = new Set(['סהכ', 'סך הכל', 'סהכ לתשלום', 'סהכ לתשלום בסיס', 'סהכ בסיס']);
const directionalMarks = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
const printedDecimal = /^(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d+))?$/u;

function label(value: string) {
    const basis = new Set<VatBasis>();
    const key = value.normalize('NFKC').replace(directionalMarks, '')
        .replace(/["״'׳.]/gu, '')
        .replace(/(?<!\p{L})(לא\s+כולל(?:ים|ות)?|ללא|לפני|כולל|עם|\+)\s*מעמ(?!\p{L})/gu, (_, marker: string) => {
            basis.add(/^(?:כולל|עם)$/u.test(marker) ? 'INCL' : 'EXCL');
            return ' ';
        })
        .replace(/\s+/gu, ' ').trim();
    return { key, basis };
}

export function findEstimateColumns(cells: string[]) {
    const labels = cells.map(label);
    const columns = (names: string[]) => labels.flatMap(({ key }, index) => names.includes(key) ? [index] : []);
    const [item, description, unit, quantity, total] = [aliases.item, aliases.description, aliases.unit, aliases.quantity, aliases.total]
        .map(columns);
    if ([item, description, unit, quantity, total].some(matches => matches.length !== 1)) return null;

    const base = columns(aliases.basePrice);
    const rate = columns([...aliases.netPrice, ...aliases.discount]);
    if (base.length > 1 || rate.length > 1 || (!rate.length && !base.length)) return null;
    // The printed contractual discount field is a usable rate only beside an identified base price.
    if (rate.length && aliases.discount.includes(labels[rate[0]].key) && !base.length) return null;
    if (!rate.length && labels.some(({ key }) => /הנחה|%/u.test(key))) return null;
    return {
        item: item[0], description: description[0], unit: unit[0], quantity: quantity[0], total: total[0],
        price: rate[0] ?? base[0], base: rate.length ? base[0] : undefined,
        width: cells.length, basis: labels[total[0]].basis,
    };
}

type EstimateColumns = NonNullable<ReturnType<typeof findEstimateColumns>>;

function decimals(value: string, maxPlaces: number) {
    const match = printedDecimal.exec(value.replace(directionalMarks, '').trim());
    if (!match) return null;
    const whole = match[1].replace(/,/gu, '');
    const fractional = match[2] ?? '';
    if (fractional.length > maxPlaces || whole.length > 16) return null;
    return { whole, fractional };
}

function moneyCents(value: string) {
    const amount = decimals(value, 2);
    return amount && BigInt(amount.whole + amount.fractional.padEnd(2, '0'));
}

function displayCents(cents: bigint): number | null {
    const integer = Number(cents);
    if (!Number.isSafeInteger(integer)) return null;
    const amount = integer / 100;
    return BigInt(amount.toFixed(2).replace('.', '')) === cents ? amount : null;
}

export function readEstimateItemCode(value: string) {
    const code = value.replace(directionalMarks, '').trim()
        .replace(/(?<=\d)[ \t]*\r?\n[ \t]*(?=\d)/gu, '');
    return /^\d{1,3}(?:\.\d{1,4}){2,4}$/u.test(code) ? code : null;
}

function readBodyLine(index: number, cells: string[], columns: EstimateColumns, itemCode: string) {
    const description = cells[columns.description].trim();
    const unit = normalizeWorkChangeUnit(cells[columns.unit]);
    const quantity = decimals(cells[columns.quantity], 6);
    const rate = moneyCents(cells[columns.price]);
    const total = moneyCents(cells[columns.total]);
    if (!description || !unit || !quantity || rate === null || total === null) return null;
    if (columns.base !== undefined) {
        const base = moneyCents(cells[columns.base]);
        if (base === null || rate > base) return null;
    }

    // Keep the multiplication and its half-cent rounding in decimal integer arithmetic.
    const numerator = BigInt(quantity.whole + quantity.fractional);
    const denominator = BigInt(10) ** BigInt(quantity.fractional.length);
    if (numerator === BigInt(0) || !Number.isSafeInteger(Number(numerator))) return null;
    const product = (numerator * rate + denominator / BigInt(2)) / denominator;
    if (product !== total) return null;

    const unitPrice = displayCents(rate);
    const lineTotal = displayCents(total);
    if (unitPrice === null || lineTotal === null) return null;
    return {
        cents: total,
        line: { index, itemCode, description, unit, quantity: Number(numerator) / Number(denominator), unitPrice, lineTotal },
    };
}

export function readEstimateFooter(cells: string[], columns: EstimateColumns) {
    const text = cells.filter((cell, index) => index !== columns.total && cell.trim());
    if (text.length !== 1) return null;
    const heading = label(text[0]);
    if (!footerLabels.has(heading.key)) return null;
    const cents = moneyCents(cells[columns.total]);
    return cents === null ? null : { cents, basis: heading.basis };
}

/** The caller supplies source-order rows of one verified table, including any unverified rows. */
export function calculateVerifiedEstimate(input: EstimateTableRow[]): VerifiedEstimate | null {
    if (input.some(({ index }, position) => !Number.isSafeInteger(index) || index < 0 ||
        (position > 0 && index <= input[position - 1].index))) return null;

    const headers = input.flatMap(({ index, cells }, position) => {
        const columns = cells && findEstimateColumns(cells);
        return columns ? [{ index, position, columns }] : [];
    });
    if (headers.length !== 1) return null;
    const [{ index: headerIndex, position: headerPosition, columns }] = headers;
    const lines = [];
    const codeCounts = new Map<string, number>();
    let footer = null;
    for (let position = headerPosition + 1; position < input.length; position += 1) {
        const { index, cells } = input[position];
        if (!cells || cells.length !== columns.width) continue;

        const parsedFooter = readEstimateFooter(cells, columns);
        if (parsedFooter) {
            footer = { ...parsedFooter, index, position };
            break;
        }

        const code = readEstimateItemCode(cells[columns.item]);
        if (!code) continue;
        codeCounts.set(code, (codeCounts.get(code) ?? 0) + 1);
        const parsedLine = readBodyLine(index, cells, columns, code);
        if (parsedLine) lines.push(parsedLine);
    }

    const rows = [];
    let subtotalCents = BigInt(0);
    for (const { line, cents } of lines) {
        if (codeCounts.get(line.itemCode) !== 1) continue;
        rows.push(line);
        subtotalCents += cents;
    }
    const subtotal = displayCents(subtotalCents);
    if (!rows.length || subtotal === null) return null;

    const complete = footer !== null && headerPosition === 0 && footer.position === input.length - 1 &&
        footer.index === headerIndex + input.length - 1 && rows.length === input.length - 2 &&
        footer.cents === subtotalCents;
    const vatLabels = new Set([...columns.basis, ...(footer?.basis ?? [])]);
    return {
        rows, subtotal, complete, totalRowIndex: footer?.index ?? null, headerIndex,
        vatBasis: vatLabels.size === 1 ? [...vatLabels][0] : null,
    };
}
