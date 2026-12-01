import 'server-only';
import { renderWritingSources } from '@/utils/business-writing-result';
import type { ProjectWritingContext } from '@/utils/project-writing-context-server';
import { requestedPriceAnalysisSubject } from '@/utils/writing-context-query';
import { matchesPriceAnalysisBoqRow, matchesRequestedLocation, matchesScope } from '@/utils/consultant-boq';
import { renderVerifiedEstimate } from '@/server/documents/verified-estimate-source.server';

const formatNumber = new Intl.NumberFormat('en-US', {maximumFractionDigits: 6});
const amount = (value: number) => formatNumber.format(value) + ' ₪';
const unitName = (unit: string) => unit === 'm2' ? 'מ״ר' : unit;
const proposedBasis = /(?:על\s+בסיס|לפי|based\s+on|на\s+основе)\s+(?:הצעת\s+(?:ה)?מחיר|דריש(?:ת|ה)(?:\s+תשלום)?|(?:quote|proposal|claim)|заявк[иеи])\s*(?:מס['׳״"]?|no\.?|№|#)?\s*(\d+)\b/iu;

const printedClaimNumber = /(?:דריש(?:ת|ה)(?:\s+תשלום)?|הצעת\s+(?:ה)?מחיר|\b(?:quote|proposal|claim)|заявк[аеи])\s*(?:מס['׳״"]?|no\.?|№|#)?\s*(\d+)(?!\d)/iu;

export function priceAnalysisDraft(context: ProjectWritingContext, question: string) {
    const heading = ['טיוטת ניתוח מחיר', 'פרויקט · ' + context.project.name];
    const entries = (context.boqRows ?? []).flatMap(row => {
        if (row.binding.status !== 'VERIFIED' || row.ambiguousItemCode || !matchesPriceAnalysisBoqRow(row, question)) return [];
        const source = context.sources.find(candidate => candidate.documentId === row.documentId
            && candidate.textHash === row.textHash && candidate.status === 'VERIFIED'
            && candidate.basis === 'DOCUMENT' && candidate.quote?.includes(row.quote));
        return source ? [{row, source}] : [];
    });
    const proposal = proposedBasis.exec(question);
    const [estimate] = context.estimates ?? [];
    const requestedWork = proposal ? question.slice(0, proposal.index) : question;
    if (proposal && context.estimates?.length === 1 && estimate?.rows.length
        && printedClaimNumber.exec(estimate.title)?.[1] === proposal[1]
        && matchesRequestedLocation(estimate.title, requestedWork)
        && (matchesScope(estimate.title, requestedWork) || estimate.rows.every(row => matchesScope(row.description, requestedWork)))) {
        const sources = estimate.sources.flatMap(ref => {
            const source = context.sources.find(candidate => candidate.documentId === ref.documentId
                && candidate.textHash === ref.textHash && candidate.status === 'VERIFIED' && candidate.basis === 'DOCUMENT'
                && candidate.quote === ref.quote && candidate.fragment?.targetId === ref.fragment.targetId
                && candidate.fragment?.proofHash === ref.fragment.proofHash);
            return source ? [source] : [];
        });
        if (sources.length && sources.length === estimate.sources.length) return {
            priceDraft: [...heading, renderVerifiedEstimate(estimate), 'מקורות ההצעה · ' + renderWritingSources(sources),
                'הנתונים משקפים הצעה שביקש הקבלן להשתמש בה כבסיס. יש לבדוק את תחולת התעריף ואת ההתאמות לפי החוזה.'].join('\n\n'),
            sources,
        };
    }
    if (!proposal && entries.length === 1) {
        const {row, source} = entries[0];
        const basis = row.vatBasis === 'EXCL' ? 'ללא מע״מ' : row.vatBasis === 'INCL' ? 'כולל מע״מ' : 'מע״מ · לא אומת';
        return {
            priceDraft: [...heading, 'עבודה ומיקום · ' + row.scope.replace(/\s+/gu, ' ').trim(),
                'סעיף · ' + row.itemCode,
                'כמות × תעריף · ' + formatNumber.format(row.quantity) + ' ' + unitName(row.unit) + ' × ' + amount(row.unitPrice)
                    + ' = ' + row.total.toFixed(2) + ' ₪',
                'מקור התעריף והכמות · ' + renderWritingSources([source]),
                'התאמות חוזיות למחיר המוצע · יש לבדוק לפי תנאי ההתקשרות של הפריט.', basis].join('\n\n'),
            sources: [source],
        };
    }
    const subject = requestedPriceAnalysisSubject(question);
    return {
        priceDraft: [...heading, subject ? 'עבודה ומיקום לפי בקשת הקבלן · ' + subject.split('\n')[0] : 'עבודה ומיקום · יש להשלים לפי מסמכי העבודה.',
            'כמות ויחידה · נדרשת שורה תואמת מהמקור.',
            'תעריף · לא נקבע בסיס מאומת וחד־משמעי לתעריף ולנוסחה.',
            'סה״כ · ממתין להשלמת בסיס החישוב.', 'מע״מ · לא אומת.'].join('\n\n'),
        sources: [],
    };
}
