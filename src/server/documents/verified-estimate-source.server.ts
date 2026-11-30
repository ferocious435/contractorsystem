import 'server-only';
import {createHash} from 'node:crypto';
import {lstat,readdir,readFile} from 'node:fs/promises';
import path from 'node:path';
import type {SupabaseClient} from '@supabase/supabase-js';
import {downloadDocumentBuffer} from '@/utils/document-storage';
import {getCurrentDocumentReading,resolveReadingVersion} from '@/utils/document-reading-history';
import {calculateVerifiedEstimate,type VerifiedEstimate} from '@/utils/verified-estimate';
import {agreedStagedEstimate,primaryFragmentReading,STAGED_ESTIMATE_REASON} from '@/utils/visual-fragment-contracts';
import {buildVisualSourceManifest} from '@/utils/visual-source-manifest';
import type {OwnedSourceDocument, ReadingAssembly, ReadingScope} from '@/utils/visual-source-reading';
import type {LetterSourceRef} from '@/utils/letter-draft-types';
import {meaningfulRetrievalTerms} from '@/utils/contract-context-selection';
import {writingRetrievalQuery} from '@/utils/writing-context-query';
import {assessDocumentSourceReadiness} from '@/utils/document-source-readiness';
import {canonicalFragmentJson,retainedFragmentComposition,verifyFragmentProof,verifyPositionedImage} from '@/server/ai/visual-fragment-proof.server';
import {record,validUuid} from '@/server/ai/contracts';
import {checkedReadingDirectory} from '@/server/ai/visual-reading-cache.server';
import {createSourceFragmentRenderer} from './visual-fragment-renderer.server';

export type EstimateSource = LetterSourceRef & {fragment: NonNullable<LetterSourceRef['fragment']>};
export type SourcedEstimate = VerifiedEstimate & {title: string; page: number; sources: EstimateSource[]};
const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
export const estimateProofHash = (proof: unknown) => digest(canonicalFragmentJson(proof));

export async function estimateProofAttestations(reading: Pick<ReadingAssembly,'units'>, runtimeDir: string) {
    const root=path.resolve(runtimeDir);
    const evidence=new Map<string,Promise<unknown[]>>();
    async function observations(jobId:string) {
        const directory=path.join(root,'jobs',jobId);
        if(!await checkedReadingDirectory(root,directory))return [];
        const notes=[];
        for(const name of await readdir(directory)){
            if(!/^fragment-observation-[a-f0-9-]{36}-[12]\.json$/u.test(name))continue;
            const file=path.join(directory,name),info=await lstat(file);
            if(!info.isFile()||info.nlink!==1||info.size>5*1024*1024)continue;
            try{notes.push(JSON.parse(await readFile(file,'utf8')) as unknown);}catch{/* An incomplete journal entry is unavailable. */}
        }
        return notes;
    }
    const result=[];
    for(const unit of reading.units){
        for(const proof of unit.composition?.proofs??[]){
            if(proof.target.address.kind!=='table-row'||!validUuid(proof.createdBy.jobId))continue;
            const {jobId}=proof.createdBy;
            if(!evidence.has(jobId))evidence.set(jobId,observations(jobId).catch(()=>[]));
            const notes=await evidence.get(jobId)!;
            const matches=(ordinal:number)=>notes.some(note=>record(note)&&note.ordinal===ordinal&&note.raw===proof.raw[ordinal-1]
                &&note.unitId===unit.unitId&&note.inputHash===proof.inputHash
                &&canonicalFragmentJson(note.scope)===canonicalFragmentJson(proof.scope)
                &&canonicalFragmentJson(note.target)===canonicalFragmentJson(proof.target)
                &&canonicalFragmentJson(note.image)===canonicalFragmentJson(proof.image)
                &&canonicalFragmentJson(note.createdBy)===canonicalFragmentJson(proof.createdBy));
            if(matches(1)&&matches(2))result.push({unitId:unit.unitId,targetId:proof.target.id,proofHash:estimateProofHash(proof)});
            if(result.length>=128)return result;
        }
    }
    return result;
}

const moneyTopic = /(?:מחיר|תחשיב|חישוב|תמחור|עלות|הנח[הת]|סכומ|סכו[םמ]|[סה]ה?["״]כ|quote|estimate|cost|price|расч[её]т|цен[аеуы]|стоимост|сумм)/iu;
function matchDocument(document: OwnedSourceDocument, sourceText: string, question: string) {
    const terms = [...meaningfulRetrievalTerms(writingRetrievalQuery(question))].filter(value => !moneyTopic.test(value));
    const contents = writingRetrievalQuery([document.title,sourceText].join('\n'));
    return terms.filter(term => contents.includes(term)).length;
}

/** Reuse the signed reading job and re-render the original before publishing monetary evidence. */
export async function loadVerifiedEstimates(client: SupabaseClient, documents: OwnedSourceDocument[],
    scope: Pick<ReadingScope,'ownerId'|'projectId'>, question: string): Promise<SourcedEstimate[]> {
    if (!moneyTopic.test(question)) return [];
    const documentsByMatch = documents.flatMap(document => {
        const current=getCurrentDocumentReading(document);
        const version=resolveReadingVersion(document,{textHash:current.textHash});
        const registry=version?.reading;
        const status=assessDocumentSourceReadiness(document).documentStatus;
        if (!version || !record(registry) || registry.format!=='PDF' || status==='DRAFT' || status==='FRAGMENT'
            || !/הצעת\s*(?:ה)?מחיר|הצעת\s*הקבלן|contractor\s+(?:offer|proposal)|quotation/iu.test(current.text)
            || !version.units?.some(unit=>unit.composition?.proofs.some(proof=>proof.target.address.kind==='table-row'))) return [];
        const score=matchDocument(document,current.text,question);
        return score>=2?[{document,version,score}]:[];
    }).sort((a,b)=>b.score-a.score);
    if (!documentsByMatch.length) return [];
    const estimates:SourcedEstimate[]=[];
    const relevant=documentsByMatch.filter(candidate=>candidate.score===documentsByMatch[0].score);
    for (const {document,version} of relevant.slice(0,3)) {
        const {data,error}=await client.from('project_ai_jobs').select('result')
            .eq('owner_id',scope.ownerId).eq('project_id',scope.projectId)
            .eq('kind','document_analysis').eq('state','SUCCEEDED')
            .eq('result->>documentId',document.id).eq('result->>textHash',version.textHash)
            .order('created_at',{ascending:false}).limit(8);
        if (error) throw error;
        const receipts=(data||[]).flatMap(row=>row.result?.sourceHash===version.sourceHash
            &&Array.isArray(row.result?.estimateFragments)?row.result.estimateFragments:[]);
        const attestations=new Set(receipts.filter(record).map(value=>JSON.stringify([value.unitId,value.targetId,value.proofHash])));
        if (!attestations.size) continue;
        try {
            const file=await downloadDocumentBuffer(client,document);
            if (digest(file)!==version.sourceHash) continue;
            const manifest=await buildVisualSourceManifest(file,String(document.title||''));
            const render=createSourceFragmentRenderer(file,String(document.title||''),manifest);
            const readingScope={...scope,documentId:document.id,sourceHash:version.sourceHash};
            for(const unit of manifest.units) {
                const page=unit.locations[0]?.page;
                if(unit.kind!=='PDF_PAGE'||!page)continue;
                const saved=retainedFragmentComposition(version.units?.find(value=>value.unitId===unit.id),unit,readingScope);
                if(!saved?.composition)continue;
                const tables=saved.tables.map(table=>table.map((_,index)=>({index,cells:null as string[]|null})));
                const primary=primaryFragmentReading(unit,saved);
                const observations=saved.views.flatMap(view=>view.confirmation?[view.reading,view.confirmation]:[view.reading]);
                const sourcesByTable=new Map<number,Map<number,EstimateSource>>();
                const images=new Map<string,Awaited<ReturnType<typeof render>>>();
                for(const proof of saved.composition.proofs) {
                    const target=proof.target,address=target.address;
                    if(address.kind!=='table-row'||!Array.isArray(proof.value))continue;
                    const proofHash=estimateProofHash(proof);
                    if(!attestations.has(JSON.stringify([unit.id,target.id,proofHash])))continue;
                    const key=JSON.stringify(proof.rect);
                    if(!images.has(key))images.set(key,await render(unit,proof.rect));
                    const image=images.get(key);
                    if(!image||!verifyFragmentProof(proof,readingScope,unit,saved,target,image)
                        ||!await verifyPositionedImage(proof,unit,render,saved))continue;
                    const rowSource=(value:string[],targetId:string,imageHash:string) => ({
                        documentId:document.id,title:document.title||null,pageLabel:String(page),quote:'| '+value.join(' | ')+' |',
                        textHash:version.textHash,basis:'DOCUMENT' as const,status:'VERIFIED' as const,manualNote:null,
                        fragment:{sourceHash:version.sourceHash,unitId:unit.id,targetId,imageHash,proofHash},
                    });
                    let group=sourcesByTable.get(address.table);
                    if(!group){group=new Map();sourcesByTable.set(address.table,group);}
                    tables[address.table][address.row].cells=proof.value;
                    group.set(address.row,rowSource(proof.value,target.id,(proof.positioned??proof.correction)?.image.sha256??proof.image.sha256));
                    if(target.reason===STAGED_ESTIMATE_REASON&&primary){
                        const layout=agreedStagedEstimate(primary,address.table,observations);
                        const footer=target.anchors.find(anchor=>anchor.id===layout?.footer.id);
                        if(layout&&footer&&Array.isArray(footer.value)){
                            const rows=tables[address.table];
                            rows.splice(layout.end,rows.length-layout.end,{index:layout.end,cells:footer.value});
                            for(const row of layout.blankRows)rows[row].cells=primary.tables[address.table][row];
                            group.set(layout.end,rowSource(footer.value,target.id,proof.image.sha256));
                        }
                    }
                    // An agreed locator row was transcribed in both targeted observations and is
                    // identified by that same proof. Reuse it for the printed subtotal check.
                    const anchors=target.reason===STAGED_ESTIMATE_REASON?target.anchors.slice(0,1):target.anchors;
                    for(const anchor of proof.positioned||proof.correction?[]:anchors) {
                        const a=anchor.address;
                        if(a.kind!=='table-row'||a.table!==address.table||!Array.isArray(anchor.value)||group.has(a.row))continue;
                        tables[a.table][a.row].cells=anchor.value;
                        group.set(a.row,rowSource(anchor.value,target.id,proof.image.sha256));
                    }
                }
                for(const [table, group] of sourcesByTable) {
                    const estimate=calculateVerifiedEstimate(tables[table]);
                    if(!estimate)continue;
                    const indices=[estimate.headerIndex,...estimate.rows.map(row=>row.index),
                        ...(estimate.totalRowIndex!==null?[estimate.totalRowIndex]:[])];
                    const sources=indices.flatMap(index=>group.get(index)??[]);
                    if(sources.length===indices.length)estimates.push({...estimate,title:String(document.title||''),page,sources});
                }
            }
        } catch (error) {
            // An unavailable original cannot produce a verified estimate.
            console.warn('[verified-estimate] Could not verify retained estimate evidence',document.id, error instanceof Error?error.name:'unknown');
        }
    }
    // Ambiguous alternatives never become a project total or a single letter figure.
    return estimates.length===1?estimates:[];
}

export function renderVerifiedEstimate(estimate: SourcedEstimate): string {
    const currency=new Intl.NumberFormat('he-IL',{minimumFractionDigits:2,maximumFractionDigits:2});
    const value=(amount:number)=>currency.format(amount)+' ₪';
    const rows=estimate.rows.map(row=>{
        const heading=`${row.itemCode} · ${row.description.replace(/\s+/gu,' ').trim()} · ${row.quantity} ${row.unit==='m2'?'מ״ר':row.unit} × ${value(row.unitPrice)}`;
        const adjustment=row.adjustment;
        if(!adjustment)return `${heading} = ${value(row.lineTotal)}`;
        return `${heading} = ${value(adjustment.baseTotal)} · לאחר הנחה של ${adjustment.discountPercent}%: ${value(adjustment.discountedTotal)} · לאחר תוספת רווח קבלני של ${adjustment.markupPercent}%: ${value(row.lineTotal)}`;
    });
    const vat=estimate.vatBasis==='EXCL'?'לפני מע״מ':estimate.vatBasis==='INCL'?'כולל מע״מ כפי שמופיע במקור':'בסיס מע״מ לא צוין בטבלה';
    return [`תחשיב בהצעת הקבלן · ${estimate.title} · עמוד ${estimate.page}`,...rows,
        `${estimate.complete?'סה״כ ההצעה':'סכום השורות המאומתות בלבד'} · ${value(estimate.subtotal)} · ${vat}`].join('\n');
}
