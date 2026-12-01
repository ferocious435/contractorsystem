const proposalIntro = 'הסכום המוצע מטעם הקבלן לאישור: ';
const proposalSuffix = ' ₪. בסיס המע״מ טעון הבהרה במסגרת האישור.';
const proposalLine = /^הסכום המוצע מטעם הקבלן לאישור: ((?:0|[1-9]\d{0,9})(?:\.\d{1,2})?) ₪\. בסיס המע״מ טעון הבהרה במסגרת האישור\.[ \t]*\r?$/gmu;

/** A proposal remains a user-entered price in the correspondence draft. */
export function validProposedPrice(value: unknown): value is string {
    return typeof value === 'string' && /^(?:0|[1-9]\d{0,9})(?:\.\d{1,2})?$/u.test(value) && Number(value) > 0;
}

export function proposedPriceLine(amount: string) {
    return proposalIntro + Number(amount).toFixed(2) + proposalSuffix;
}

export function proposedPriceFromLetter(text: string) {
    const matches = [...text.matchAll(proposalLine)];
    const amount = matches.length === 1 ? matches[0][1] : undefined;
    return validProposedPrice(amount) ? amount : '';
}

export function withoutProposedPriceLine(text: string) {
    return text.replace(proposalLine, '').trim();
}
