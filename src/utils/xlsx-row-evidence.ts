export type XlsxNativeRow = {
    sheet: string;
    row: number;
    cells: {address: string; value: string; kind: 'text' | 'number' | 'boolean'; formula?: string}[];
};
