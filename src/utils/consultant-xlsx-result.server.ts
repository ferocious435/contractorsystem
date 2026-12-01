import {renderWritingSources} from './business-writing-result';
import type {ProjectWritingContext} from './project-writing-context-server';
import {renderVerifiedEstimate, type SourcedEstimate} from '@/server/documents/verified-estimate-source.server';

const number = new Intl.NumberFormat('en-US', {minimumFractionDigits: 2, maximumFractionDigits: 2});
const amount = (value: string) => number.format(value as `${number}`) + ' ₪';

export function consultantXlsxResult(context: ProjectWritingContext, estimate?: SourcedEstimate) {
    const comparison = context.xlsxAmounts, references = context.xlsxSources;
    if (!comparison?.observations.length || references?.length !== comparison.observations.length) return;
    const lines = comparison.observations.map((observation, index) => {
        const source = references[index];
        const amounts = [observation.contractor, observation.supervisor].flatMap(cell =>
            cell ? [cell.header + ' — ' + amount(cell.value) + ' (' + cell.address + ')'] : []);
        const status = observation.status ? ' · הסטטוס הרשום: ' + observation.status.value + ' (' + observation.status.address + ')' : '';
        return source.title + ' · גיליון ' + source.sheet + ', שורה ' + source.row + ' [' + source.sourceId + ']\n'
            + amounts.join(' · ') + status;
    });
    const difference = comparison.supervisorDifference;
    const ref = (observation: typeof comparison.observations[number]) =>
        references.find(source => source.documentId === observation.documentId && source.sheet === observation.sheet && source.row === observation.row)?.sourceId;
    const comparisonText = difference
        ? 'הפער בין הסכומים בשתי הטבלאות בעמודות הבדיקה הוא ' + amount(difference.amount)
            + ' [' + ref(difference.left) + ', ' + ref(difference.right) + '].'
        : comparison.difference && Number(comparison.difference) !== 0
            ? 'הפער בין הסכום בעמודת הקבלן לסכום בעמודת הבדיקה הוא ' + amount(String(Math.abs(Number(comparison.difference)))) + '.'
            : '';
    const work = comparison.observations[0];
    const workLabel = (work.claimId ? 'סעיף ' + work.claimId.value + ' · ' : '') + work.description.value.replace(/\s+/gu,' ').trim();
    const response = ['השוואת הסכומים הרשומים בטבלאות', workLabel, ...lines, comparisonText,
        'בסיס מע״מ לא אומת עבור הסכומים המוצגים. הסכומים והסטטוסים מובאים כפי שנרשמו במקורות. תחולת המחירון ואישור תשלום בנפרד לא אומתו.',
        ...(estimate ? ['תחשיב נפרד מתוך הצעת הקבלן:\n'+renderVerifiedEstimate(estimate)] : [])].filter(Boolean).join('\n\n');
    const estimateSources = context.sources.filter(source => source.fragment);
    const details = [renderWritingSources(estimateSources), ...context.unverified.map(source => source.reason)].filter(Boolean).join('\n\n');
    return {response, details, xlsxSources: references, sourceIds: [...references, ...estimateSources].map(source => source.sourceId),
        ...(estimate ? {estimate} : {})};
}
