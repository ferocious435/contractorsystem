import { record } from '@/server/ai/contracts';
import { validReadingHash } from '@/utils/visual-source-reading';

export const OWNER_CONFIRMED_LENGTH = 'source_reading_owner_confirmed_length';

export function parseOwnerConfirmedLength(value: unknown) {
    if (!record(value)) return null;
    const { sourceHash, page, metres, printedLabel, location } = value;
    if (!validReadingHash(sourceHash) || typeof page !== 'number' || !Number.isInteger(page) || page < 1 || page > 10000
        || typeof metres !== 'number' || !Number.isFinite(metres) || metres <= 0
        || typeof printedLabel !== 'string' || !/^\d{1,10}(?:[.,]\d{1,10})?$/u.test(printedLabel)
        || typeof location !== 'string' || !location.trim() || location.length > 200 || /[\r\n]/u.test(location)) return null;
    return { sourceHash, page, metres, printedLabel, location: location.trim() };
}
