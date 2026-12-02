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
    adjustment?: { baseTotal: number; discountPercent: number; discountedTotal: number; markupPercent: number };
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
const proposalFooterLabels = new Set(['סהכ לבקשה', 'סהכ להצעת מחיר']);
const directionalMarks = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
const printedDecimal = /^(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d+))?$/u;
const wholePercent = BigInt(10000);

type EstimateColumns = {
    item: number; description: number; unit: number; quantity: number; total: number;
    price: number; base?: number; width: number; basis: Set<VatBasis>;
    stages?: { baseTotal: number; discount: number; discounted: number; markup: number; workDescription?: number };
};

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

export function findEstimateColumns(cells: string[]): EstimateColumns | null {
    const labels = cells.map(label);
    const columns = (names: string[]) => labels.flatMap(({ key }, index) => names.includes(key) ? [index] : []);
    const [markup] = columns(['תוספת רווח קבלני']);
    if (markup !== undefined) {
        const [item, description, unit, quantity, price, discount, discounted, totals, markups] = [aliases.item,
            ['תאור סעיפים', 'תיאור סעיפים'], aliases.unit, ['כמות חוזה', ...aliases.quantity], aliases.basePrice,
            ['אחוז הנחה(עפי החוזה)', 'אחוז הנחה (עפי החוזה)', 'אחוז הנחה'], aliases.netPrice, aliases.total,
            ['תוספת רווח קבלני']].map(columns);
        if ([item, description, unit, quantity, price, discount, discounted, markups].some(matches => matches.length !== 1)
            || totals.length !== 2) return null;
        // The printed order disambiguates the two identically titled total columns in either orientation.
        const direction = Math.sign(markup - discounted[0]);
        const total = markup + direction;
        const baseTotal = discount[0] - direction;
        if (discounted[0] + direction !== markup || discounted[0] - direction !== discount[0]
            || !totals.includes(total) || !totals.includes(baseTotal) || baseTotal - direction !== price[0]) return null;
        const work = columns(['תאור עבודה', 'תיאור עבודה']);
        return { item: item[0], description: description[0], unit: unit[0], quantity: quantity[0], price: price[0],
            total, width: cells.length, basis: labels[total].basis,
            stages: { baseTotal, discount: discount[0], discounted: discounted[0], markup, workDescription:work.length===1?work[0]:undefined } };
    }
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

function proposalCents(value: string) {
    return moneyCents(value.replace(directionalMarks, '').trim().replace(/^(?:₪\s*)|(?:\s*₪)$/u, ''));
}

function percentPoints(value: string, discount: boolean) {
    const sign = discount ? '[-−]' : '\\+?';
    const match = new RegExp(`^${sign}(\\d{1,3}(?:\\.\\d{1,2})?)\\s*%$`, 'u').exec(value.replace(directionalMarks, '').trim());
    if (!match) return null;
    const [whole, fraction = ''] = match[1].split('.');
    const points = BigInt(whole + fraction.padEnd(2, '0'));
    return discount && points > wholePercent ? null : points;
}

const roundDecimal = (numerator: bigint, denominator: bigint) => (numerator + denominator / BigInt(2)) / denominator;

function displayCents(cents: bigint): number | null {
    const integer = Number(cents);
    if (!Number.isSafeInteger(integer)) return null;
    const amount = integer / 100;
    return BigInt(amount.toFixed(2).replace('.', '')) === cents ? amount : null;
}

function multiplyQuantity(quantity: NonNullable<ReturnType<typeof decimals>>, rate: bigint) {
    const numerator = BigInt(quantity.whole + quantity.fractional);
    if (numerator === BigInt(0) || !Number.isSafeInteger(Number(numerator))) return null;
    const denominator = BigInt(10) ** BigInt(quantity.fractional.length);
    return {product: roundDecimal(numerator * rate, denominator), value: Number(numerator) / Number(denominator)};
}

export function calculateEstimateLineProduct(quantityText: string, unitPriceText: string) {
    const quantity = decimals(quantityText, 6);
    const rate = moneyCents(unitPriceText);
    if (!quantity || rate === null) return null;
    const multiplication = multiplyQuantity(quantity, rate);
    const unitPrice = displayCents(rate);
    const total = multiplication && displayCents(multiplication.product);
    return multiplication && unitPrice !== null && total !== null
        ? {quantity: multiplication.value, unitPrice, total} : null;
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
    const amount = columns.stages ? proposalCents : moneyCents;
    const rate = amount(cells[columns.price]);
    const total = amount(cells[columns.total]);
    if (!description || !unit || !quantity || rate === null || total === null) return null;
    if (columns.base !== undefined) {
        const base = moneyCents(cells[columns.base]);
        if (base === null || rate > base) return null;
    }

    // Keep the multiplication and its half-cent rounding in decimal integer arithmetic.
    const multiplication = multiplyQuantity(quantity, rate);
    if (!multiplication) return null;
    const {product, value: quantityValue} = multiplication;
    let adjustment: EstimateLine['adjustment'];
    if (columns.stages) {
        const stages = columns.stages;
        const discount = percentPoints(cells[stages.discount], true);
        const markup = percentPoints(cells[stages.markup], false);
        if (discount === null || markup === null || amount(cells[stages.baseTotal]) !== product) return null;
        const discounted = roundDecimal(product * (wholePercent - discount), wholePercent);
        if (amount(cells[stages.discounted]) !== discounted || roundDecimal(discounted * (wholePercent + markup), wholePercent) !== total) return null;
        const baseTotal = displayCents(product), discountedTotal = displayCents(discounted);
        if (baseTotal === null || discountedTotal === null) return null;
        adjustment = { baseTotal, discountPercent: Number(discount) / 100, discountedTotal, markupPercent: Number(markup) / 100 };
    } else if (product !== total) return null;

    const unitPrice = displayCents(rate);
    const lineTotal = displayCents(total);
    if (unitPrice === null || lineTotal === null) return null;
    return {
        cents: total,
        line: { index, itemCode, description, unit, quantity: quantityValue, unitPrice, lineTotal,
            ...(adjustment ? { adjustment } : {}) },
    };
}

export function readProposalFooter(cells: string[]) {
    const printed = cells.filter(cell => cell.trim());
    const pair = printed.length === 1 ? printed[0].split(/\s*:\s*/u) : printed;
    if (pair.length !== 2) return null;
    for (const [heading, amount] of [pair, pair.toReversed()]) {
        const parsed = label(heading.replace(/:\s*$/u, ''));
        const cents = proposalCents(amount);
        if (proposalFooterLabels.has(parsed.key) && cents !== null) return { ...parsed, cents };
    }
    return null;
}

export function readEstimateFooter(cells: string[], columns: EstimateColumns) {
    if (columns.stages) return readProposalFooter(cells);
    if (cells.length !== columns.width) return null;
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
        if (!cells) continue;

        const parsedFooter = readEstimateFooter(cells, columns);
        if (parsedFooter) {
            footer = { ...parsedFooter, index, position };
            break;
        }

        if (cells.length !== columns.width) continue;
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
        input.every(({ index }, position) => index === headerIndex + position) &&
        rows.length === input.slice(1, -1).filter(({ cells }) => !columns.stages || !cells?.length || cells.some(cell => cell.trim())).length &&
        footer.cents === subtotalCents;
    const vatLabels = new Set([...columns.basis, ...(footer?.basis ?? [])]);
    return {
        rows, subtotal, complete, totalRowIndex: footer?.index ?? null, headerIndex,
        vatBasis: vatLabels.size === 1 ? [...vatLabels][0] : null,
    };
}
