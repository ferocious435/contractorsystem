import {record, validUuid} from '@/server/ai/contracts';
import {validReadingHash} from './visual-source-reading';

export type ConsultantXlsxSource = {
    sourceId: string;
    documentId: string;
    title: string;
    sourceHash: string;
    rowsHash: string;
    sheet: string;
    row: number;
    headerRow: number;
};

export function savedConsultantXlsxSources(value: unknown): ConsultantXlsxSource[] {
    if (!record(value) || !Array.isArray(value.xlsxSources)) return [];
    const validRow = (row: unknown) => Number.isSafeInteger(row) && Number(row) > 0 && Number(row) <= 1048576;
    return value.xlsxSources.filter((source): source is ConsultantXlsxSource => record(source)
        && typeof source.sourceId === 'string' && /^S[1-9]\d*$/u.test(source.sourceId) && validUuid(source.documentId)
        && typeof source.title === 'string' && !!source.title && validReadingHash(source.sourceHash) && validReadingHash(source.rowsHash)
        && typeof source.sheet === 'string' && !!source.sheet.trim() && source.sheet.length <= 31
        && validRow(source.row) && validRow(source.headerRow) && Number(source.headerRow) < Number(source.row));
}

export function xlsxReadingUrl(projectId: string, source: ConsultantXlsxSource, row: number): string {
    return '/api/documents/reading?' + new URLSearchParams({
        projectId, documentId: source.documentId, sourceHash: source.sourceHash, rowsHash: source.rowsHash,
        sheet: source.sheet, row: String(row),
    });
}
