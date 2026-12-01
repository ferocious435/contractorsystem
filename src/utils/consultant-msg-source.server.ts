import 'server-only';
import type {SupabaseClient} from '@supabase/supabase-js';
import type {LetterSourceRef} from './letter-draft-types';
import type {OwnedSourceDocument} from './visual-source-reading';
import {latestReadingAttempt,resolveMsgReadingPart,resolveReadingVersion} from './document-reading-history';
import {downloadDocumentBuffer} from './document-storage';
import {verifyDocumentSourceHash} from './document-source-hash.server';
import {selectContractContext} from './contract-context-selection';
import {writingRetrievalQuery} from './writing-context-query';
import {assessDocumentSourceReadiness} from './document-source-readiness';
import {CAD_MODEL_ATTRIBUTE_HEADING} from './msg-source-manifest';
import {extractMsgSource} from '@/server/documents/msg-source.server';
import {renderCadSheets} from '@/server/documents/cad-source.server';
import {record} from '@/server/ai/contracts';

const words=(value:string)=>value.normalize('NFKC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu)??[];
const phrase=(value:string)=>' '+words(value).join(' ')+' ';
const pointRequest=/(?:נקוד|מפלס|גובה|point|elevation|точк|отметк)/iu;
const named=(title:string,question:string)=> {
    const name=title.replace(/\.msg$/iu,'');
    const subject=name.split(/\s+[-–—]\s+/u,1)[0];
    return [name,subject].some(value=>words(value).length>=3&&phrase(value).trim().length>=8&&question.includes(phrase(value)));
};

type DrawingExcerpt={name:string;quote:string;records:string[]};
function requestedDrawingExcerpts(text:string,question:string):DrawingExcerpt[] {
    const lines=text.split('\n'),header=lines.indexOf(CAD_MODEL_ATTRIBUTE_HEADING);
    if(header<0)return [];
    const attributes:Array<{value:Record<string,unknown>;offset:number}>=[];
    for(const [i,line] of lines.slice(header+1).entries()){
        let value:unknown;try{value=JSON.parse(line);}catch{break;}
        if(!record(value)||typeof value.handle!=='string'||typeof value.tag!=='string'||typeof value.value!=='string'||!Array.isArray(value.position))break;
        attributes.push({value,offset:header+i+1});
    }
    return attributes.flatMap(item=>{
        if(item.value.tag!=='NAME'||typeof item.value.value!=='string'||!words(item.value.value).length||!question.includes(phrase(item.value.value)))return [];
        const heights=attributes.filter(p=>p.value.tag==='ELEV'&&p.value.handle===item.value.handle&&JSON.stringify(p.value.position)===JSON.stringify(item.value.position));
        if(heights.length!==1)return [];
        const height=heights[0],records=lines.slice(Math.min(item.offset,height.offset),Math.max(item.offset,height.offset)+1),quote=records.join('\n');
        return quote.length<=1500?[{name:item.value.value,quote,records}]:[];
    });
}

export async function loadNamedPartialMsgSource(client:SupabaseClient,documents:readonly OwnedSourceDocument[],scope:{ownerId:string;projectId:string},question:string,
    deps={download:downloadDocumentBuffer,extract:extractMsgSource,render:renderCadSheets}) {
    const query=phrase(question);
    const matches=documents.filter(doc=>doc.project_id===scope.projectId&&typeof doc.title==='string'&&/\.msg$/iu.test(doc.title)&&named(doc.title,query));
    if(matches.length!==1)return null;
    const document=matches[0],latest=latestReadingAttempt(document),attempt=latest??resolveReadingVersion(document,{}),reading=attempt?.reading;
    const documentStatus=assessDocumentSourceReadiness(document).documentStatus;
    if(documentStatus==='DRAFT'||documentStatus==='FRAGMENT')return null;
    if(!attempt||!record(reading)||reading.format!=='MSG'||reading.currentTextHash!==attempt.textHash||reading.complete!==false
        ||!Array.isArray(reading.issues)||!latest&&reading.issues.includes('MSG_CURRENT_TEXT_IS_PREVIOUS_VERSION')
        ||!record(reading.msg)||!record(reading.msg.scope)||!Array.isArray(reading.msg.parts))return null;
    const expectedScope=reading.msg.scope;
    if(expectedScope.ownerId!==scope.ownerId||expectedScope.projectId!==scope.projectId||expectedScope.documentId!==document.id||expectedScope.sourceHash!==attempt.sourceHash)return null;

    const sources:Array<LetterSourceRef&{sourceId:string}>=[];
    const gaps=[{documentId:document.id,title:document.title??null,reason:'נבדקו רק החלקים המצוטטים מההודעה ומקובץ המדידה. שאר הקבצים והקשר לנקודות בשטח עדיין דורשים אסמכתה.'}];
    const quote=(value:string,partId:string,title:string|null)=>{
        const location=resolveMsgReadingPart(attempt,{partId,quote:value});
        if(!location)return;
        sources.push({sourceId:'S'+(sources.length+1),documentId:document.id,title,pageLabel:null,quote:value,textHash:attempt.textHash,
            ...(location.parentId?{msgPart:{sourceHash:attempt.sourceHash,partId}}:{}),basis:'DOCUMENT',status:'VERIFIED',manualNote:null});
    };
    try{
        const bytes=await deps.download(client,document);
        if(!verifyDocumentSourceHash(bytes,attempt.sourceHash))return {sources,gaps};
        const extraction=await deps.extract(bytes);
        const root=extraction.parts.find(part=>part.id===extraction.rootPartId);
        if(extraction.sourceHash!==attempt.sourceHash||!root?.body?.complete||root.issues.length)return {sources,gaps};

        const body=root.body.text.trim();
        const passages=body.length<=3600?[body]:selectContractContext({id:document.id,extracted_text:body},writingRetrievalQuery(question),2600).source_anchors.map(anchor=>anchor.quote);
        for(const value of passages.filter(Boolean))quote(value,root.id,document.title??null);

        if(pointRequest.test(question)){
            const drawings=extraction.parts.filter(part=>/\.dwg$/iu.test(part.name));
            const namedDrawings=drawings.filter(part=>query.includes(phrase(part.name)));
            const candidates=(namedDrawings.length?namedDrawings:drawings).flatMap(part=>{
                const saved=resolveMsgReadingPart(attempt,{partId:part.id});
                const excerpts=saved&&saved.payloadHash===part.payloadHash?requestedDrawingExcerpts(saved.text,query):[];
                return excerpts.length?[{part,excerpts}]:[];
            });
            const counts=new Map<string,number>();
            for(const {excerpts} of candidates)for(const excerpt of excerpts){
                const name=phrase(excerpt.name);
                counts.set(name,(counts.get(name)??0)+1);
            }
            for(const [name,count] of counts)if(count>1)gaps.push({documentId:document.id,title:document.title??null,
                reason:'נקודת המדידה '+name.trim()+' מופיעה ביותר מרישום אחד. נדרש לזהות את השרטוט והנקודה לפני שימוש בגובה.'});
            const selections=candidates.map(({part,excerpts})=>({part,excerpts:excerpts.filter(excerpt=>counts.get(phrase(excerpt.name))===1)}))
                .filter(({excerpts})=>excerpts.length>0);
            if(selections.length<=4&&counts.size<=12)for(const {part,excerpts} of selections){
                const file=extraction.payloads.get(part.id);
                if(!file||!part.payloadHash||!verifyDocumentSourceHash(file,part.payloadHash))continue;
                const drawing=await deps.render(file,[]).catch(()=>null);
                if(drawing?.sourceHash!==part.payloadHash)continue;
                const verified=new Set(drawing.modelAttributes?.map(item=>JSON.stringify(item)));
                for(const excerpt of excerpts)if(excerpt.records.every(item=>verified.has(item)))quote(excerpt.quote,part.id,part.name);
            }
        }
    }catch{/* Source bytes or a native part could not be verified. */}
    return {sources,gaps};
}
