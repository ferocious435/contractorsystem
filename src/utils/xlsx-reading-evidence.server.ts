import 'server-only';
import {createHash,createHmac,timingSafeEqual} from 'node:crypto';
import type {DocumentSourceInput} from './document-source-readiness';
import {validReadingHash, VISUAL_READING_RULES, VISUAL_READING_VERSION,type ReadingScope} from './visual-source-reading';
import {XLSX_NATIVE_VERSION,scalarProductReferences,type XlsxNativeRow,type XlsxNativeVersion} from './xlsx-row-evidence';

type XlsxReadingEvidence = {version: XlsxNativeVersion; rows: XlsxNativeRow[]; rowsHash: string; signature:string};

const object = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export function validXlsxRowNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 1048576;
}

const validVersion = (value: unknown): value is XlsxNativeVersion =>
    value === XLSX_NATIVE_VERSION || value === 'xlsx-source-v2';

function validRows(value: unknown, version: XlsxNativeVersion): value is XlsxNativeRow[] {
    if (!Array.isArray(value)) return false;
    const rows = new Set<string>();
    for (const row of value) {
        if (!object(row) || typeof row.sheet !== 'string' || !row.sheet.trim() || row.sheet.length > 31
            || !validXlsxRowNumber(row.row) || !Array.isArray(row.cells) || !row.cells.length) return false;
        const rowKey = JSON.stringify([row.sheet, row.row]);
        if (rows.has(rowKey)) return false;
        rows.add(rowKey);
        const addresses = new Set<string>();
        for (const cell of row.cells) {
            if (!object(cell) || typeof cell.address !== 'string' || !/^[A-Z]{1,3}[1-9]\d{0,6}$/u.test(cell.address)
                || Number(cell.address.replace(/^[A-Z]+/u, '')) !== row.row || addresses.has(cell.address)
                || typeof cell.value !== 'string' || !['text','number','boolean','formula'].includes(String(cell.kind))
                || cell.kind === 'formula' && (version !== XLSX_NATIVE_VERSION || cell.formula !== undefined || !scalarProductReferences(cell.value))
                || cell.formula !== undefined && (typeof cell.formula !== 'string' || !cell.formula.startsWith('='))) return false;
            addresses.add(cell.address);
        }
    }
    return true;
}

function fingerprint(rows: readonly XlsxNativeRow[]): string {
    return digest(JSON.stringify(rows.map(row => [row.sheet, row.row,
        row.cells.map(cell => [cell.address, cell.value, cell.kind, cell.formula ?? null])])));
}

function signature(version:XlsxNativeVersion,projectId:string,documentId:string,sourceHash:string,rowsHash:string):string|undefined {
    const key=process.env.SUPABASE_SERVICE_ROLE_KEY;
    if(!key)return;
    return createHmac('sha256',key).update(JSON.stringify([version,projectId,documentId,sourceHash,rowsHash])).digest('hex');
}

export function sealXlsxReading(nativeVerification: unknown,scope?:ReadingScope): XlsxReadingEvidence | undefined {
    if (!object(nativeVerification) || !validVersion(nativeVerification.version) || !validRows(nativeVerification.rows,nativeVerification.version)) return;
    const {version,rows} = nativeVerification;
    if(!scope)return;
    const rowsHash=fingerprint(rows),proof=signature(version,scope.projectId,scope.documentId,scope.sourceHash,rowsHash);
    return proof ? {version,rows,rowsHash,signature:proof} : undefined;
}

/** Bound to the reading job and current bytes. Other workbook regions may still require review. */
export function savedXlsxReading(document: DocumentSourceInput & {id:string;project_id:string}): XlsxReadingEvidence | undefined {
    if (!['COMPLETED','REQUIRES_REVIEW'].includes(document.ocr_status ?? '')
        || ![document.title, document.storage_path, document.file_url].some(value => /\.xlsx(?:$|[?#])/iu.test(value ?? ''))
        || !object(document.parsed_json) || !object(document.parsed_json.source_reading)) return;
    const reading = document.parsed_json.source_reading;
    if (reading.version !== VISUAL_READING_VERSION || reading.format !== 'XLSX'
        || !validReadingHash(reading.sourceHash) || reading.sourceHash !== document.content_hash
        || !validReadingHash(reading.manifestHash) || !validReadingHash(reading.currentTextHash)
        || reading.currentTextHash !== document.extracted_text_hash || reading.currentTextHash !== digest(document.extracted_text ?? '')
        || !object(reading.createdBy) || reading.createdBy.rulesVersion !== VISUAL_READING_RULES
        || typeof reading.createdBy.jobId !== 'string' || !reading.createdBy.jobId
        || !Number.isSafeInteger(reading.createdBy.profileRevision) || Number(reading.createdBy.profileRevision) < 1
        || !object(reading.xlsx) || !validVersion(reading.xlsx.version) || !validRows(reading.xlsx.rows,reading.xlsx.version)
        || !validReadingHash(reading.xlsx.signature)
        || reading.xlsx.rowsHash !== fingerprint(reading.xlsx.rows)) return;
    const proof=signature(reading.xlsx.version,document.project_id,document.id,reading.sourceHash,reading.xlsx.rowsHash);
    if(!proof||!timingSafeEqual(Buffer.from(proof,'hex'),Buffer.from(reading.xlsx.signature,'hex')))return;
    return {version:reading.xlsx.version,rows:reading.xlsx.rows,rowsHash:reading.xlsx.rowsHash,signature:reading.xlsx.signature};
}

export function formatXlsxReadingRow(row: XlsxNativeRow): string {
    return row.cells.map(({address, value, formula, kind}) =>
        address + '\t' + (kind === 'formula' ? '\t' + JSON.stringify(value) : JSON.stringify(value) + (formula ? '\t' + JSON.stringify(formula) : ''))).join('\n');
}
