import type {SupabaseClient} from '@supabase/supabase-js';
import {assessDocumentSourceReadiness,DOCX_READING_VERSION} from './document-source-readiness';
import {selectContractContext,contractRetrievalWeights,meaningfulRetrievalTerms} from './contract-context-selection';
import {getPreferredProjectAmount,isTrustedBaseContractRow,type LedgerLikeRow} from './project-financials';
import {summarizeIndividualPricing,type IndividualPricingSummary} from './individual-pricing';
import type {LetterSourceRef} from './letter-draft-types';
import {asksForPriceAnalysisDraft,asksForPricingAuthority,asksForXlsxAmounts,requestedPricingClauses,writingRetrievalQuery} from './writing-context-query';
import {getCurrentDocumentReading,getPdfReadingReviewPages} from './document-reading-history';
import {validReadingHash,type OwnedSourceDocument,type ReadingLocation} from './visual-source-reading';
import {selectWritingTopicContext, type WritingTopicSelection} from './writing-topic-context';
import {anchorSourceRange} from './radar-evidence-assessment';
import {downloadDocumentBuffer} from './document-storage';
import {verifyDocumentSourceHash} from './document-source-hash.server';
import {savedXlsxReading} from './xlsx-reading-evidence.server';
import {selectXlsxBoqLine,type XlsxBoqLine} from './consultant-xlsx-boq';
import {selectConsultantXlsxAmounts} from './consultant-xlsx-amounts';
import type {ConsultantXlsxSource} from './consultant-xlsx-sources';
import {selectConsultantBoqRows,type ConsultantBoqDocument,type ConsultantBoqRow} from './consultant-boq';
import {loadVerifiedEstimates,type SourcedEstimate} from '@/server/documents/verified-estimate-source.server';
import {record} from '@/server/ai/contracts';
import {loadNamedPartialMsgSource} from './consultant-msg-source.server';
export class ProjectWritingError extends Error {constructor(readonly code:string,readonly status:number,message:string){super(message);}}
export async function ownedWritingProject(client: SupabaseClient, projectId: string, userId: string) {
    const {data, error} = await client.from('projects').select('*').eq('id', projectId).eq('contractor_id', userId).maybeSingle();
    if (error) throw error;
    if (!data || data.id !== projectId || data.contractor_id !== userId) throw new ProjectWritingError('PROJECT_FORBIDDEN', 403, 'הפרויקט אינו זמין בחשבון הזה.');
    return data as Record<string, unknown>;
}
export interface ProjectWritingContext {
    project: {id: string; name: string};
    sources: Array<LetterSourceRef & {sourceId: string}>;
    unverified: Array<{documentId: string; title?: string | null; reason: string; reviewPages?:number[]}>;
    money: {scope: 'PROJECT'; baseNet: number | null; variations: IndividualPricingSummary};
    omittedCount: number;
    focusedMsg?:boolean;
    boqRows?:ConsultantBoqRow[];
    estimates?:SourcedEstimate[];
    pricingClauseSourceIds?:string[];
    xlsxAmounts?:ReturnType<typeof selectConsultantXlsxAmounts>;
    xlsxSources?:ConsultantXlsxSource[];
    xlsxBoq?:{line:XlsxBoqLine; source:ProjectWritingContext['sources'][number]; reading:ConsultantXlsxSource};
    visualContext?:Array<{documentId:string;title:string|null;textHash:string;description:string;location:ReadingLocation}>;
    sharedEmbeddedImages?:Array<Array<{documentId:string;title:string;anchor:string}>>;
}
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
type WritingDocument = ConsultantBoqDocument;

function findSharedEmbeddedImages(documents:readonly WritingDocument[]):NonNullable<ProjectWritingContext['sharedEmbeddedImages']> {
    const groups=new Map<string,Map<string,{documentId:string;title:string;anchor:string}>>();
    for(const document of documents){
        const reading=record(document.parsed_json)?document.parsed_json.source_reading:null;
        if(!document.title?.toLowerCase().endsWith('.docx')||!document.storage_path
            ||!record(reading)||reading.version!==DOCX_READING_VERSION||!validReadingHash(document.content_hash)
            ||reading.sourceHash!==document.content_hash||!Array.isArray(reading.images)
            ||reading.images.length!==reading.expectedImageReferences)continue;
        for(const image of reading.images){
            if(!record(image)||!validReadingHash(image.sha256)||typeof image.anchor!=='string'
                ||!image.anchor.startsWith('word/document.xml#')||image.part!=='word/document.xml')continue;
            const group=groups.get(image.sha256)??new Map();
            if(!group.has(document.id))group.set(document.id,{documentId:document.id,title:document.title,anchor:image.anchor});
            groups.set(image.sha256,group);
        }
    }
    return Array.from(groups.values()).filter(group=>group.size>1).slice(0,8).map(group=>Array.from(group.values()).slice(0,8));
}
export async function savedProjectDocuments(client: SupabaseClient, projectId: string): Promise<WritingDocument[]> {
    const result: WritingDocument[] = []; let expected: number | null = null;
    for (let start = 0; ; start += 1000) {
        const {data, error, count} = await client.from('documents')
            .select('id,project_id,title,category,extracted_text,extracted_text_hash,parsed_json,ocr_status,storage_bucket,storage_path,file_url,content_hash,created_at,deleted_at', {count: 'exact'})
            .eq('project_id', projectId).is('deleted_at', null).order('id').range(start, start + 999);
        if (error) throw error;
        if (!Array.isArray(data) || !Number.isSafeInteger(count) || count! < 0 || (expected !== null && expected !== count)
            || data.length !== Math.min(1000, Math.max(0, count! - start)) || data.some(row => row.project_id !== projectId)) {
            throw new ProjectWritingError('LOCAL_CONTEXT_INCOMPLETE', 503, 'קריאת המסמכים השמורים אינה מלאה ועקבית. יש לנסות שוב.');
        }
        expected = count; result.push(...data);
        if (result.length >= count!) break;
    }
    if (new Set(result.map(row => row.id)).size !== result.length) throw new ProjectWritingError('LOCAL_CONTEXT_INCOMPLETE', 503, 'קריאת המסמכים כוללת כפילויות.');
    return result;
}
function pricingClauseAnchors(document: WritingDocument, text: string, numbers: readonly string[]) {
    const headings = [...text.matchAll(/^[ \t]*(\d{1,3}(?:\.\d{1,3}){1,3})\.?[ \t]+/gmu)];
    const pageBreaks = [...text.matchAll(/--\s*\d+\s+of\s+\d+\s*--/gu)];
    const ranges = headings.flatMap((heading, index) => {
        const clause = heading[1];
        if (!numbers.includes(clause)) return [];
        const end = headings.slice(index + 1).find(next => !next[1].startsWith(clause + '.'))?.index ?? text.length;
        const limit = Math.min(end, heading.index + 4800);
        let start = heading.index;
        const parts = [];
        for (const boundary of pageBreaks.filter(marker => marker.index >= start && marker.index < limit)) {
            parts.push({start, end: boundary.index});
            start = boundary.index + boundary[0].length;
        }
        parts.push({start, end: limit});
        return parts;
    });
    return ranges.flatMap(({start, end}) => {
        const slice = text.slice(start, end);
        const quote = slice.trim();
        if (!quote) return [];
        const offset = start + slice.indexOf(quote);
        return [{document, anchor: anchorSourceRange({...document, extracted_text: text}, offset, offset + quote.length)}];
    });
}

async function savedLedgerRows(client: SupabaseClient, projectId: string): Promise<Record<string, unknown>[]> {
    const result: Record<string, unknown>[] = []; let expected: number | null = null;
    for (let start = 0; ; start += 1000) {
        const {data, error, count} = await client.from('pricing_ledger').select('*', {count: 'exact'})
            .eq('project_id', projectId).order('id').range(start, start + 999);
        if (error) throw error;
        if (!Array.isArray(data) || !Number.isSafeInteger(count) || count! < 0 || (expected !== null && expected !== count)
            || data.some(row => row.project_id !== projectId) || (data.length === 0 && start < count!)) {
            throw new ProjectWritingError('LOCAL_CONTEXT_INCOMPLETE', 503, 'לא הושלמה קריאה עקבית של התמחורים השמורים. יש לנסות שוב.');
        }
        expected = count; result.push(...data);
        if (result.length >= count!) break;
    }
    if (new Set(result.map(row => row.id)).size !== result.length || result.length !== expected) throw new ProjectWritingError('LOCAL_CONTEXT_INCOMPLETE', 503, 'קריאת התמחורים אינה מלאה.');
    return result;
}
/** Reads saved data only. A context excerpt never establishes contractual authority. */
export async function loadProjectWritingContext(client: SupabaseClient, projectId: string, userId: string, question: string, previousQuestion = '', options: {includeTopicHistory?: boolean;includeVerifiedEstimates?:boolean} = {}): Promise<ProjectWritingContext> {
    const project = await ownedWritingProject(client, projectId, userId);
    const [documents, rows] = await Promise.all([
        savedProjectDocuments(client, projectId),
        savedLedgerRows(client, projectId),
    ]);
    if(options.includeTopicHistory&&!asksForPricingAuthority(question)&&!asksForPriceAnalysisDraft(question)&&!asksForXlsxAmounts(question)){
        const focus=await loadNamedPartialMsgSource(client,documents as OwnedSourceDocument[],{ownerId:userId,projectId},question);
        if(focus)return {project:{id:projectId,name:typeof project.name==='string'?project.name:''},sources:focus.sources,
            unverified:focus.gaps,focusedMsg:true,omittedCount:0,money:{scope:'PROJECT',baseNet:null,variations:summarizeIndividualPricing([])}};
    }
    const unverified: ProjectWritingContext['unverified'] = [];
    const current=new Map(documents.map(document=>[document.id,getCurrentDocumentReading(document)]));
    const estimates=options.includeVerifiedEstimates?await loadVerifiedEstimates(client,documents,{ownerId:userId,projectId},question):[];
    const xlsxWorkbooks = (options.includeTopicHistory || options.includeVerifiedEstimates) && asksForXlsxAmounts(question) ? documents.flatMap(document => {
        const purpose = assessDocumentSourceReadiness(document).documentStatus;
        if (!document.title || !(document.storage_path || document.file_url) || purpose === 'DRAFT' || purpose === 'FRAGMENT'
            || !validReadingHash(document.content_hash)) return [];
        const evidence = savedXlsxReading(document);
        return evidence?.rows.length ? [{documentId: document.id, title: document.title, sourceHash: document.content_hash,
            rowsHash: evidence.rowsHash, rows: evidence.rows}] : [];
    }) : [];
    const currentXlsxAmounts = options.includeTopicHistory && xlsxWorkbooks.length ? selectConsultantXlsxAmounts(xlsxWorkbooks, question) : undefined;
    const xlsxQuestion = currentXlsxAmounts && !currentXlsxAmounts.observations.length && previousQuestion.trim()
        && /(?:מה ההבדל|השוואה|difference|compare|сравни|расхожд)/iu.test(question) ? question + '\n' + previousQuestion : question;
    const initialXlsxAmounts = xlsxQuestion === question ? currentXlsxAmounts : selectConsultantXlsxAmounts(xlsxWorkbooks, xlsxQuestion);
    const workbookLines = xlsxWorkbooks.flatMap(workbook => {
        const line = selectXlsxBoqLine(workbook.rows, question, current.get(workbook.documentId)!.text);
        return line ? [{workbook,line}] : [];
    });
    const selectedIds = new Set(initialXlsxAmounts?.observations.map(observation => observation.documentId));
    for (const {workbook} of workbookLines) selectedIds.add(workbook.documentId);
    const matchedXlsxWorkbooks = await Promise.all(xlsxWorkbooks.filter(workbook => selectedIds.has(workbook.documentId)).map(async workbook => {
        const original = documents.find(document => document.id === workbook.documentId)!;
        const bytes = await downloadDocumentBuffer(client,original).catch(() => null);
        if (bytes && verifyDocumentSourceHash(bytes,workbook.sourceHash)) return workbook;
        unverified.push({documentId:workbook.documentId,title:workbook.title,reason:workbook.title+' — גרסת קובץ המקור לא אומתה.'});
        return null;
    }));
    const checkedWorkbooks = matchedXlsxWorkbooks.filter(workbook => workbook !== null);
    const xlsxAmounts = !initialXlsxAmounts || checkedWorkbooks.length === selectedIds.size ? initialXlsxAmounts
        : selectConsultantXlsxAmounts(checkedWorkbooks,xlsxQuestion);
    const checkedLines = workbookLines.filter(({workbook}) => checkedWorkbooks.includes(workbook));
    const workbookLine = checkedLines.length === 1 ? checkedLines[0] : undefined;
    const readable = documents.filter(document => assessDocumentSourceReadiness(document).canCompare);
    // The latest question chooses its own excerpts. Earlier topics are fallback
    // context for follow-ups; combining them could clip away the current subject.
    const queries = [question, ...(previousQuestion.trim() ? [previousQuestion] : [])].map(value => {
        const query = writingRetrievalQuery(value);
        const weights = contractRetrievalWeights(readable.map(document => current.get(document.id)!.text), meaningfulRetrievalTerms(query));
        const acronyms = writingRetrievalQuery((value.match(/[א-ת]{1,5}[״"׳'][א-ת]{1,3}|\b[A-Z]{2,6}\b/gu)||[]).join(' '));
        for(const term of meaningfulRetrievalTerms(acronyms)) weights.set(term,Math.max(1,weights.get(term)||0)*12);
        return {query, weights};
    });
    const topicDocuments = options.includeTopicHistory ? readable.map(document => ({id: document.id, title: document.title || null,
        text: current.get(document.id)!.text, textHash: current.get(document.id)!.textHash})) : [];
    const topic = options.includeTopicHistory ? selectWritingTopicContext(topicDocuments, question) : null;
    const previousTopic = options.includeTopicHistory && previousQuestion.trim() ? selectWritingTopicContext(topicDocuments, previousQuestion) : null;
    const asksForPricing=options.includeTopicHistory&&asksForPricingAuthority(question);
    const requestedClauses=asksForPricing?requestedPricingClauses(question):[];
    const clauseCandidates=requestedClauses.length ? readable.flatMap(document => document.category === 'CONTRACT'
        ? pricingClauseAnchors(document, current.get(document.id)!.text, requestedClauses) : []) : [];
    const pricingTopic=asksForPricing
        ? selectWritingTopicContext(topicDocuments,'מחירון תעריף תמורה מחירי יחידות פקודת שינויים'):null;
    for (const warning of [...topic?.warnings || [], ...previousTopic?.warnings || [], ...pricingTopic?.warnings || []]) {
        const document = documents.find(document => document.id === warning.documentId);
        unverified.push({...warning, title: document?.title || null, reason: (document?.title ? document.title + ' — ' : '') + warning.reason});
    }
    const generalCandidates = documents.flatMap(document => {
        const readiness = assessDocumentSourceReadiness(document);
        const label = document.title ? document.title + ' — ' : '';
        if (!readiness.canCompare) {
            const reasons = {UNREADABLE: 'לא נקרא תוכן מהימן', EXTRACTION_INCOMPLETE: 'קריאת המקור לא הושלמה', DRAFT: 'מסמך מסומן כטיוטה', FRAGMENT: 'המקור מסומן כקטע בלבד'};
            const reviewPages=options.includeTopicHistory?getPdfReadingReviewPages(document):[];
            unverified.push({documentId: document.id, title: document.title || null, reason: label + (reasons[readiness.status as keyof typeof reasons] || 'מצב המקור דורש בדיקה'),
                ...(reviewPages.length?{reviewPages}:{})}); return [];
        }
        let limited = false;
        const excerpts = queries.flatMap(({query, weights}, priority) => {
            const selection = selectContractContext({id: document.id, extracted_text: current.get(document.id)!.text}, query, 2400, weights);
            if (selection.limitations.some(reason => reason !== 'no_subject_match')) limited = true;
            return selection.source_anchors.map((anchor, part) => ({document, anchor, part, priority, score: selection.relevance_score || 0}));
        });
        if (limited) unverified.push({documentId: document.id, title: document.title || null, reason: label + 'נבחר קטע מוגבל; יש לבדוק את ההקשר וההפניות המלאים'});
        return excerpts;
    }).sort((a, b) => a.priority - b.priority || a.part - b.part || b.score - a.score || a.document.id.localeCompare(b.document.id));
    const topicCandidatesFor = (selection: WritingTopicSelection | null) => (selection?.sources || []).flatMap(source => {
        const document = readable.find(document => document.id === source.documentId);
        return document ? [{document, anchor: anchorSourceRange({...document, extracted_text: current.get(document.id)!.text}, source.anchor.start, source.anchor.end)}] : [];
    });
    const topicCandidates = [...topicCandidatesFor(topic),...topicCandidatesFor(pricingTopic)], previousTopicCandidates = topicCandidatesFor(previousTopic);
    const allTopicCandidates = [...topicCandidates, ...previousTopicCandidates];
    const boqRows = options.includeTopicHistory ? selectConsultantBoqRows(documents.map(document=>({...document,
        extracted_text:current.get(document.id)!.text,extracted_text_hash:current.get(document.id)!.textHash})),question,
        topicCandidates.map(({anchor})=>anchor)) : [];
    const boqCandidates = boqRows.flatMap(row=>[row,...[row.revision.dateEvidence,row.revision.designationEvidence,
        row.revision.printedDateEvidence,row.revision.identifier?.evidence].filter(anchor=>!!anchor)]
        .map(anchor=>({document:documents.find(document=>document.id===row.documentId)!,anchor})));
    const candidates = topic ? [...clauseCandidates, ...topicCandidates.slice(0,8), ...boqCandidates, ...topicCandidates.slice(8), ...generalCandidates.filter(candidate => candidate.priority === 0),
        ...previousTopicCandidates, ...generalCandidates.filter(candidate => candidate.priority > 0)] : [...clauseCandidates,...boqCandidates,...generalCandidates];
    const sources: ProjectWritingContext['sources'] = []; const pricingClauseSourceIds: string[] = [];
    const seen = new Set<string>(); let characters = 0;
    for(const source of estimates.flatMap(estimate=>estimate.sources)){
        sources.push({...source,sourceId:'S'+(sources.length+1)});
        characters+=source.quote?.length??0;
    }
    let xlsxBoq: ProjectWritingContext['xlsxBoq'];
    if (workbookLine) {
        const {workbook,line} = workbookLine;
        const {documentId,title,sourceHash,rowsHash} = workbook;
        const sourceId = 'S'+(sources.length+1);
        const source: ProjectWritingContext['sources'][number] = {sourceId,documentId,title,pageLabel:null,quote:line.quote,
            basis:'DOCUMENT',status:'VERIFIED',manualNote:null,textHash:current.get(documentId)!.textHash};
        sources.push(source);
        characters += line.quote.length;
        seen.add(JSON.stringify([documentId,line.start,line.end]));
        xlsxBoq = {line,source,reading:{sourceId,documentId,title,sourceHash,rowsHash,sheet:line.sheet,row:line.row,headerRow:line.headerRow}};
    }
    for (const {document, anchor} of candidates) {
        const key = JSON.stringify([document.id, anchor.start, anchor.end]);
        const requestedClause = clauseCandidates.some(candidate=>candidate.anchor===anchor);
        if (seen.has(key)) continue;
        if (sources.length >= 32 || characters + anchor.quote.length > 32000) {
            if(requestedClause)unverified.push({documentId:document.id,title:document.title||null,reason:'לא כל נוסחי הסעיפים המבוקשים נכללו בהקשר.'});
            if(boqCandidates.some(candidate=>candidate.anchor===anchor))unverified.push({documentId:document.id,title:document.title||null,reason:'לא כל אסמכתאות כתב הכמויות נכללו בתקציב ההקשר.'});
            if (allTopicCandidates.some(source => source.document.id === document.id && source.anchor.start === anchor.start && source.anchor.end === anchor.end)
                && !unverified.some(source => source.documentId === document.id && source.reason.includes('לא כל הקטעים הקשורים'))) {
                unverified.push({documentId: document.id, title: document.title || null, reason: (document.title ? document.title + ' — ' : '') + 'לא כל הקטעים הקשורים נכללו בהקשר; אין להסיק מכך שההיסטוריה נבדקה במלואה.'});
            }
            continue;
        }
        if (!requestedClause && topic && allTopicCandidates.length && !allTopicCandidates.some(source => source.anchor === anchor)
            && sources.some(source => source.documentId === document.id && source.quote && anchor.quote.includes(source.quote))) continue;
        if (!anchor.quote.trim() || current.get(document.id)!.text.slice(anchor.start, anchor.end) !== anchor.quote) continue;
        const sourceId = 'S' + (sources.length + 1);
        if(requestedClause)pricingClauseSourceIds.push(sourceId);
        sources.push({sourceId, documentId: document.id, title: document.title || null,
            pageLabel: anchor.page === null ? null : String(anchor.page), quote: anchor.quote,
            basis: 'DOCUMENT', status: 'VERIFIED', manualNote: null,textHash:current.get(document.id)!.textHash}); characters += anchor.quote.length; seen.add(key);
    }
    const visualContext:NonNullable<ProjectWritingContext['visualContext']>=[];let visualCharacters=0;
    for(const document of readable)for(const description of current.get(document.id)!.visualDescriptions){
        const relevant=sources.some(source=>source.documentId===document.id)||queries.some(({query,weights})=>
            selectContractContext({id:document.id,extracted_text:description.text},query,2400,weights).source_anchors.length>0);
        if(!relevant)continue;
        if(visualContext.length>=32||visualCharacters+description.text.length>8000){unverified.push({documentId:document.id,title:document.title||null,reason:'לא כל תיאורי התרשימים נכללו בהקשר שנבחר'});continue;}
        visualContext.push({documentId:document.id,title:document.title||null,textHash:current.get(document.id)!.textHash,description:description.text,location:description.location});visualCharacters+=description.text.length;
    }
    const traced = rows.filter(row => isTrustedBaseContractRow(row as LedgerLikeRow));
    const tracedComplete = traced.length > 0 && traced.every(row => finite(row.quantity) && row.quantity >= 0 && finite(row.unit_price_excl_vat));
    const budgetKnown = finite(project.budget) && project.budget > 0;
    const baseNet = traced.length && !tracedComplete ? null : tracedComplete || budgetKnown ? getPreferredProjectAmount(budgetKnown ? project.budget as number : null, rows as LedgerLikeRow[]) : null;
    const variations = summarizeIndividualPricing(rows);
    if ([baseNet, variations.totalInclVat, ...Object.values(variations.byStatus).map(status => status.totalInclVat)]
        .some(amount => amount !== null && (!Number.isFinite(amount) || !Number.isSafeInteger(Math.round(amount * 100))))) {
        throw new ProjectWritingError('LOCAL_CONTEXT_INCOMPLETE', 503, 'סכום הפרויקט גדול מטווח הדיוק הכספי שניתן לאמת. יש לבדוק את הנתונים השמורים.');
    }
    const sharedEmbeddedImages=options.includeTopicHistory?findSharedEmbeddedImages(documents.filter(document=>queries.some(({query,weights})=>
        selectContractContext({id:document.id,extracted_text:current.get(document.id)!.text},query,2400,weights).source_anchors.length>0))):[];
    const xlsxSources = xlsxAmounts?.observations.flatMap(({documentId, sheet, row, headerRow}, index) => {
        const workbook = xlsxWorkbooks.find(item => item.documentId === documentId);
        return workbook ? [{sourceId: 'S'+(sources.length+index+1), documentId, title: workbook.title,
            sourceHash: workbook.sourceHash, rowsHash: workbook.rowsHash, sheet, row, headerRow}] : [];
    });
    return {project: {id: projectId, name: typeof project.name === 'string' ? project.name : ''}, sources, unverified,
        ...(sharedEmbeddedImages.length?{sharedEmbeddedImages}:{}),
        ...(estimates.length?{estimates}:{}),
        ...(pricingClauseSourceIds.length?{pricingClauseSourceIds}:{}),
        ...(xlsxAmounts?.observations.length?{xlsxAmounts, xlsxSources}:{}),
        ...(xlsxBoq ? {xlsxBoq} : {}),
        money: {scope: 'PROJECT', baseNet, variations},visualContext,
        ...(options.includeTopicHistory?{boqRows:boqRows.filter(row=>sources.some(source=>source.documentId===row.documentId&&source.quote?.includes(row.quote)))}:{}),
        omittedCount: Math.max(0, documents.length - new Set([...sources.map(source => source.documentId), ...visualContext.map(source=>source.documentId),...unverified.map(source => source.documentId),...xlsxSources?.map(source=>source.documentId) || []]).size)};
}
