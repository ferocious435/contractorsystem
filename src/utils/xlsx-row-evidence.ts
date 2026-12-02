export const XLSX_NATIVE_VERSION = 'xlsx-source-v3';
export type XlsxNativeVersion = 'xlsx-source-v2' | typeof XLSX_NATIVE_VERSION;

export type XlsxNativeRow = {
    sheet: string;
    row: number;
    cells: {address: string; value: string; kind: 'text' | 'number' | 'boolean' | 'formula'; formula?: string}[];
};

export function scalarProductReferences(formula: string): [string, string] | null {
    const address = '(\\$?[A-Z]{1,3}\\$?[1-9]\\d{0,6})';
    const product = new RegExp('^=\\s*' + address + '\\s*\\*\\s*' + address + '\\s*$', 'iu');
    const mmult = new RegExp('^=\\s*MMULT\\(\\s*' + address + '\\s*,\\s*' + address + '\\s*\\)\\s*$', 'iu');
    const match = product.exec(formula) || mmult.exec(formula);
    return match ? [match[1].replaceAll('$', '').toUpperCase(), match[2].replaceAll('$', '').toUpperCase()] : null;
}
