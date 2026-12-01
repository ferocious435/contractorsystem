import 'server-only';
import {createHash} from 'node:crypto';
import {assessDocumentSourceReadiness,hasDocumentBodyText,type DocumentSourceInput} from './document-source-readiness';
import {VISUAL_READING_VERSION,VISUAL_READING_RULES,validReadingHash,type SourceManifest,type VerifiedUnit,type ReadingAssembly,
    type VisualDescription,type VisualReadingVerification,type OwnedSourceDocument,type DocumentReadingPatch,type ReadingTextVersion,type EffectiveDocumentReading,type ReadingScope} from './visual-source-reading';
import {savedXlsxReading,sealXlsxReading} from './xlsx-reading-evidence.server';
import type {MsgReadingPart} from './msg-source-types';
import {verifiedReadingUnit,retainedReadingUnit} from '@/server/ai/visual-reading-cache.server';

const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const object=(value:unknown):value is Record<string,unknown>=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const json=(document:OwnedSourceDocument)=>object(document.parsed_json)?document.parsed_json:{};
const viewWithoutBytes=(v:SourceManifest['units'][number]['views'][number])=>({id:v.id,sha256:v.sha256,width:v.width,height:v.height,rect:v.rect});

/** A local OCR pass must not replace a server reading, including its unresolved units. */
export function hasSavedVisualReading(saved:DocumentSourceInput,sourceHash=saved.content_hash):boolean {
    const parsed=object(saved.parsed_json)?saved.parsed_json:{},reading=parsed.source_reading;
    return object(reading)&&reading.version===VISUAL_READING_VERSION&&validReadingHash(sourceHash)&&reading.sourceHash===sourceHash
        &&reading.currentTextHash===hash(String(saved.extracted_text||''))&&reading.currentTextHash===saved.extracted_text_hash
        &&object(reading.createdBy)&&typeof reading.createdBy.jobId==='string'&&reading.createdBy.rulesVersion===VISUAL_READING_RULES
        &&Number.isSafeInteger(reading.createdBy.profileRevision)&&(reading.createdBy.profileRevision as number)>0;
}

/** Physical page addresses for manual review. They attest to no content on the page. */
export function getPdfReadingReviewPages(saved:OwnedSourceDocument):number[] {
    const reading=json(saved).source_reading;
    if(!(saved.storage_path?.trim()||saved.file_url?.trim())||!hasSavedVisualReading(saved)
        ||!object(reading)||reading.format!=='PDF'||reading.complete!==false
        ||!validReadingHash(reading.manifestHash)||!Array.isArray(reading.expectedUnits))return [];

    const pages=new Map<number,boolean>();
    for(const unit of reading.expectedUnits){
        if(!object(unit)||unit.kind!=='PDF_PAGE'||!Array.isArray(unit.locations)||unit.locations.length!==1)continue;
        const location=unit.locations[0];
        if(!object(location)||Object.keys(location).length!==1||typeof location.page!=='number'
            ||!Number.isSafeInteger(location.page)||location.page<1||unit.id!=='pdf:'+location.page)continue;
        pages.set(location.page,!pages.has(location.page)&&unit.status==='REQUIRES_REVIEW');
    }
    return [...pages].filter(([,requiresReview])=>requiresReview).map(([page])=>page).sort((a,b)=>a-b);
}

export function readingAnalysisFingerprint(reading:unknown):string {
    const canonical=(value:unknown):unknown=>Array.isArray(value)?value.map(canonical):object(value)?Object.fromEntries(Object.keys(value).sort()
        .filter(key=>key!=='createdBy').map(key=>[key,canonical(value[key])])):value;
    return hash(JSON.stringify(canonical(reading)));
}

export function assembleDocumentReading(manifest:SourceManifest,units:VerifiedUnit[],scope?:ReadingScope):ReadingAssembly {
    const expected=new Set(manifest.units.map(u=>u.id)),byId=new Map<string,VerifiedUnit>();
    for(const unit of units){if(!expected.has(unit.unitId)||byId.has(unit.unitId))throw Error('Unexpected or repeated source reading');byId.set(unit.unitId,unit);}
    const issues=[...manifest.issues],visualDescriptions:VisualDescription[]=[];
    const expectedUnits=manifest.units.map(unit=>{
        const verified=byId.get(unit.id);
        const complete=Boolean(verified?.complete&&validReadingHash(verified.inputHash)&&verified.textHash===hash(verified.text)
            &&verified.uncertainties.length===0&&verified.views.length===unit.views.length&&unit.views.length>0
            &&unit.views.every(view=>verified.views.filter(proof=>proof.viewId===view.id&&proof.imageHash===view.sha256).length===1)
            &&(!verified.composition||verifiedReadingUnit(verified,unit,scope)));
        if(!complete)issues.push('Unverified unit: '+unit.id);
        if(complete&&verified?.contentRole!=='BRANDING_ONLY'&&verified?.visualDescription.trim())for(const location of unit.locations)visualDescriptions.push({unitId:unit.id,location,text:verified.visualDescription});
        return {id:unit.id,kind:unit.kind,locations:unit.locations,views:unit.views.map(viewWithoutBytes),status:complete?'READ' as const:'REQUIRES_REVIEW' as const,
            inputHash:verified?.inputHash||'',textHash:verified?.textHash||'',literalHasBody:hasDocumentBodyText(verified?.text||''),visualHasContent:Boolean(verified?.visualDescription.trim()),
            verifiedViews:(verified?.views||[]).map(proof=>({viewId:proof.viewId,imageHash:proof.imageHash,textHash:proof.textHash,method:proof.method,confirmationHash:proof.confirmationHash,
                ...(proof.drawingDimensionNotesHash?{drawingDimensionNotesHash:proof.drawingDimensionNotesHash}:{}),
                ...(proof.readingImage?{readingImage:proof.readingImage}:{}),...(proof.confirmationImage?{confirmationImage:proof.confirmationImage}:{}),
                ...(proof.emptyPageProof?{emptyPageProof:proof.emptyPageProof}:{}),...(proof.recognitionVersion?{recognitionVersion:proof.recognitionVersion}:{})})),uncertainties:verified?.uncertainties||['Unit not read'],
            ...(verified?.composition&&scope?{composition:{version:verified.composition.version,baseEvidenceHash:verified.composition.baseEvidenceHash,evidenceHash:verified.composition.evidenceHash,scope:{...scope},
                accepted:verified.composition.proofs.map(proof=>({targetId:proof.target.id,address:proof.target.address,rect:proof.rect,imageHash:proof.image.sha256})),pending:verified.composition.pending,issues:verified.composition.issues}}:{}),
            ...(verified?.contentRole?{contentRole:verified.contentRole}:{}),...(verified?.nonBlockingNotes?.length?{nonBlockingNotes:verified.nonBlockingNotes}:{})};
    });
    const msg=manifest.msg?structuredClone(manifest.msg):undefined;
    if(msg)for(const part of msg.parts)part.textRanges=[];
    let textLength=0;
    const text=manifest.assembly.map(block=>{
        const remember=(value:string)=>{if(msg&&block.msgPartId){const part=msg.parts.find(p=>p.id===block.msgPartId);if(!part)issues.push('MSG_ASSEMBLY_PART_UNKNOWN');else if(value.length){const last=part.textRanges.at(-1);if(last?.end===textLength)last.end+=value.length;else part.textRanges.push({start:textLength,end:textLength+value.length});}}textLength+=value.length;return value;};
        if(block.kind==='native')return remember(block.text);
        const unit=manifest.units.find(u=>u.id===block.unitId);
        if(!unit){issues.push('Unknown assembly unit: '+block.unitId);return '';}
        const verified=byId.get(unit.id),entry=expectedUnits.find(u=>u.id===unit.id);
        const literal=entry?.status==='READ'||verified?.composition&&retainedReadingUnit(verified,unit,scope)?verified!.text:unit.localText;
        return remember(manifest.format==='PDF'||manifest.format==='MSG'&&unit.kind==='PDF_PAGE'?`\n[PAGE ${unit.locations[0]?.page}]\n${literal}\n`:literal);
    }).join('');
    if(msg)for(const part of [...msg.parts].reverse())part.status=part.nativeComplete&&part.issues.length===0&&part.unitIds.every(id=>expectedUnits.some(u=>u.id===id&&u.status==='READ'))&&msg.parts.filter(p=>p.parentId===part.id).every(p=>p.status==='READ')?'READ':'REQUIRES_REVIEW';
    const textHash=hash(text);
    const xlsx=manifest.format==='XLSX'?sealXlsxReading(manifest.nativeVerification,scope):undefined;
    const verification:VisualReadingVerification={version:VISUAL_READING_VERSION,sourceHash:manifest.sourceHash,currentTextHash:textHash,manifestHash:manifest.manifestHash,
        format:manifest.format,nativeComplete:manifest.issues.length===0,expectedUnits,issues,complete:issues.length===0,...(msg?{msg}:{}),...(xlsx?{xlsx}:{}),
        // The live handler replaces these deliberately invalid placeholders with the actual job provenance.
        createdBy:{jobId:'',rulesVersion:VISUAL_READING_RULES,profileRevision:0}};
    return {text,textHash,verification,units,visualDescriptions};
}

function descriptions(value:unknown):VisualDescription[] {
    return Array.isArray(value)?value.filter((v):v is VisualDescription=>object(v)&&typeof v.unitId==='string'&&typeof v.text==='string'&&object(v.location)):[];
}
function currentVersion(saved:OwnedSourceDocument):ReadingTextVersion {
    const text=String(saved.extracted_text||''),parsed=json(saved);
    return {sourceHash:String(saved.content_hash||''),textHash:hash(text),text,reading:parsed.source_reading??null,
        visualDescriptions:descriptions(parsed.source_reading_visual_descriptions),...(Array.isArray(parsed.source_reading_units)?{units:parsed.source_reading_units as VerifiedUnit[]}: {})};
}
function readingVersions(saved:OwnedSourceDocument):ReadingTextVersion[] {
    const current=currentVersion(saved),history=json(saved).source_reading_history;
    const versions=[current,...(Array.isArray(history)?history:[]).filter((v):v is ReadingTextVersion=>object(v)&&v.sourceHash===current.sourceHash
        &&typeof v.text==='string'&&v.textHash===hash(v.text))];
    return versions.filter((v,i)=>validReadingHash(v.sourceHash)&&versions.findIndex(other=>other.textHash===v.textHash&&other.sourceHash===v.sourceHash)===i);
}

export function latestReadingAttempt(saved:OwnedSourceDocument):ReadingTextVersion|null {
    const current=currentVersion(saved),reading=current.reading;
    if(!object(reading)||reading.version!==VISUAL_READING_VERSION||reading.format!=='MSG'||reading.complete!==false
        ||reading.sourceHash!==current.sourceHash||reading.currentTextHash!==current.textHash
        ||!Array.isArray(reading.issues)||!reading.issues.includes('MSG_CURRENT_TEXT_IS_PREVIOUS_VERSION'))return null;
    const savedHash=reading.latestAttemptTextHash;
    if(savedHash!==undefined&&!validReadingHash(savedHash))return null;
    const history=readingVersions(saved).filter(version=>version.textHash!==current.textHash).reverse();
    return history.find(version=>(savedHash===undefined||version.textHash===savedHash)&&object(version.reading)
        &&version.reading.version===VISUAL_READING_VERSION&&version.reading.format==='MSG'&&version.reading.complete===false
        &&version.reading.sourceHash===version.sourceHash&&version.reading.currentTextHash===version.textHash)??null;
}

export function createReadingPatch(saved:OwnedSourceDocument,reading:ReadingAssembly):DocumentReadingPatch {
    if(!validReadingHash(reading.verification.sourceHash)||saved.content_hash&&reading.verification.sourceHash!==saved.content_hash||reading.textHash!==hash(reading.text))throw Error('Reading does not match the saved source');
    const parsed=json(saved),previousReading=parsed.source_reading;
    if(!saved.content_hash&&object(previousReading)&&validReadingHash(previousReading.sourceHash)
        &&previousReading.sourceHash!==reading.verification.sourceHash)throw Error('Previous reading belongs to a different source');
    // A first verified hash of this stored file must not strand its earlier transcript.
    const before=currentVersion({...saved,content_hash:saved.content_hash||reading.verification.sourceHash}),retainPrevious=!reading.verification.complete&&before.text.length>0;
    const text=retainPrevious?before.text:reading.text,textHash=hash(text);
    const history=Array.isArray(parsed.source_reading_history)?[...parsed.source_reading_history]:[];
    if(object(previousReading)&&reading.verification.format==='MSG'
        &&readingAnalysisFingerprint(previousReading)!==readingAnalysisFingerprint(reading.verification)){
        const evidenceHash=readingAnalysisFingerprint(previousReading);
        if(!history.some(v=>object(v)&&v.sourceHash===before.sourceHash&&v.textHash===before.textHash&&v.evidenceHash===evidenceHash))history.push({...before,evidenceHash});
    }
    if(before.text&&before.textHash!==textHash&&!history.some(v=>object(v)&&v.sourceHash===before.sourceHash&&v.textHash===before.textHash))history.push(before);
    // Keep the full newly assembled source even when another region is still unresolved.
    // The previous transcript stays current; the new attempt is an explicitly partial version.
    if(retainPrevious&&reading.text&&reading.textHash!==textHash
        &&!history.some(value=>object(value)&&value.sourceHash===reading.verification.sourceHash&&value.textHash===reading.textHash)){
        history.push({sourceHash:reading.verification.sourceHash,textHash:reading.textHash,text:reading.text,
            reading:reading.verification,visualDescriptions:reading.visualDescriptions,units:reading.units});
    }
    const changed=before.textHash!==textHash;
    const previousUnits=Array.isArray(parsed.source_reading_units)?parsed.source_reading_units:[];
    if(previousUnits.length&&JSON.stringify(previousUnits)!==JSON.stringify(reading.units)){
        const unitsHash=hash(JSON.stringify(previousUnits));
        if(!history.some(value=>object(value)&&value.sourceHash===before.sourceHash&&value.unitsHash===unitsHash)){
            const index=history.findIndex(value=>object(value)&&value.sourceHash===before.sourceHash&&value.textHash===before.textHash&&!value.unitsHash);
            const previous={...(index<0?before:history[index]),unitsHash,units:structuredClone(previousUnits)};
            if(index<0)history.push(previous);else history[index]=previous;
        }
    }
    let currentReading={...reading.verification,currentTextHash:textHash};
    let currentDescriptions=reading.visualDescriptions;
    if(retainPrevious&&textHash!==reading.textHash&&currentReading.msg){
        if(object(previousReading)&&previousReading.version===VISUAL_READING_VERSION&&previousReading.format==='MSG'&&previousReading.currentTextHash===before.textHash&&Array.isArray(previousReading.expectedUnits)&&Array.isArray(previousReading.issues))currentReading=structuredClone(previousReading) as unknown as VisualReadingVerification;
        else {
            const msg=structuredClone(currentReading.msg);for(const part of msg.parts){part.textRanges=[];part.status='REQUIRES_REVIEW';part.nativeComplete=false;}
            currentReading={...currentReading,complete:false,nativeComplete:false,msg,issues:[...currentReading.issues,'MSG_CURRENT_TEXT_IS_PREVIOUS_VERSION']};
        }
        currentReading={...currentReading,complete:false,nativeComplete:false,issues:[...new Set([...currentReading.issues,'MSG_CURRENT_TEXT_IS_PREVIOUS_VERSION'])]};
        if(reading.text)currentReading.latestAttemptTextHash=reading.textHash;
        else delete currentReading.latestAttemptTextHash;
        currentDescriptions=before.visualDescriptions||[];
    }
    return {extracted_text:text,extracted_text_hash:textHash,ocr_status:reading.verification.complete?'COMPLETED':'REQUIRES_REVIEW',processed_at:new Date().toISOString(),
        parsed_json:{...parsed,source_reading:currentReading,source_reading_units:reading.units,
            source_reading_visual_descriptions:currentDescriptions,source_reading_history:history,
            ...(changed?{analysis_stale:true,analysis_reading_text_hash:typeof parsed.analysis_reading_text_hash==='string'?parsed.analysis_reading_text_hash:before.textHash}:{})}};
}

type ReadingQuery={textHash?:string;quote?:string;page?:number;partId?:string};

/** A quote/page belongs to one physical MSG part; never choose the first duplicate. */
export function resolveMsgReadingPart(version:ReadingTextVersion,query:ReadingQuery):MsgReadingPart|null {
    const reading=version.reading;
    if(!object(reading)||reading.format!=='MSG'||!object(reading.msg)||reading.msg.sourceHash!==version.sourceHash
        ||reading.currentTextHash!==version.textHash||!Array.isArray(reading.msg.parts)||!Array.isArray(reading.expectedUnits))return null;
    const units=reading.expectedUnits;
    const candidates=reading.msg.parts.flatMap((part):MsgReadingPart[]=>{
        if(!object(part)||!validReadingHash(part.id)||query.partId&&part.id!==query.partId||typeof part.name!=='string'
            ||!Array.isArray(part.textRanges)||!Array.isArray(part.unitIds)||!part.unitIds.every(id=>typeof id==='string')
            ||!['MESSAGE','FILE','INLINE'].includes(String(part.kind))||!['READ','REQUIRES_REVIEW'].includes(String(part.status)))return [];
        const unitIds=part.unitIds as string[];
        let end=0;
        const ranges=part.textRanges;
        if(!ranges.every(range=>{if(!object(range)||!Number.isInteger(range.start)||!Number.isInteger(range.end)||Number(range.start)<end
            ||Number(range.end)<Number(range.start)||Number(range.end)>version.text.length)return false;end=Number(range.end);return true;}))return [];
        const text=ranges.map(range=>version.text.slice(range.start,range.end)).join('');
        if(query.quote&&!text.includes(query.quote))return [];
        if(query.page!==undefined&&(!Number.isInteger(query.page)||query.page<1||!units.some(unit=>object(unit)&&unitIds.includes(String(unit.id))
            &&Array.isArray(unit.locations)&&unit.locations.some(location=>object(location)&&location.msgPartId===part.id&&location.page===query.page))))return [];
        return [{id:part.id,name:part.name,kind:part.kind as MsgReadingPart['kind'],parentId:typeof part.parentId==='string'?part.parentId:null,
            mimeType:typeof part.mimeType==='string'?part.mimeType:'application/octet-stream',payloadHash:validReadingHash(part.payloadHash)?part.payloadHash:null,
            unitIds:part.unitIds as string[],status:part.status as MsgReadingPart['status'],text}];
    });
    return candidates.length===1?candidates[0]:null;
}

export function resolveReadingVersion(saved:OwnedSourceDocument,query:ReadingQuery):ReadingTextVersion|null {
    let versions=readingVersions(saved);
    if(query.textHash)versions=versions.filter(v=>v.textHash===query.textHash);
    versions=versions.filter(v=>{
        if(object(v.reading)&&v.reading.format==='MSG'&&(query.partId||query.quote||query.page!==undefined))return resolveMsgReadingPart(v,query)!==null;
        return !query.partId&&(!query.quote||v.text.includes(query.quote));
    });
    if(query.page!==undefined)versions=versions.filter(v=>{
        if(!Number.isInteger(query.page)||query.page!<1)return false;
        if(!object(v.reading))return true;
        if(v.reading.version===VISUAL_READING_VERSION&&Array.isArray(v.reading.expectedUnits))return v.reading.expectedUnits.some(unit=>object(unit)&&Array.isArray(unit.locations)&&unit.locations.some(l=>object(l)&&l.page===query.page));
        return typeof v.reading.totalPages!=='number'||query.page!<=v.reading.totalPages;
    });
    if(!query.textHash&&!query.quote)return versions[0]??null;
    return versions.length===1?versions[0]:null;
}

export function getCurrentDocumentReading(saved:OwnedSourceDocument):EffectiveDocumentReading {
    const current=currentVersion(saved);
    return {text:current.text,textHash:current.textHash,sourceHash:current.sourceHash,visualDescriptions:current.visualDescriptions||[],
        ready:assessDocumentSourceReadiness({...saved,extracted_text_hash:current.textHash}).canCompare};
}
export function projectDocumentForCatalog(saved:OwnedSourceDocument):OwnedSourceDocument {
    const parsed={...json(saved)};
    for(const key of ['source_reading_history','source_reading_units','source_reading_attempt_units','raw_response','raw_model_response','source_reading_raw'])delete parsed[key];
    if(object(parsed.source_reading)&&parsed.source_reading.xlsx){
        const reading={...parsed.source_reading};
        delete reading.xlsx;
        parsed.source_reading={...reading,xlsxRowsAvailable:Boolean(savedXlsxReading(saved))};
    }
    parsed.source_reading_versions=readingVersions(saved).map(({sourceHash,textHash})=>({sourceHash,textHash}));
    return {...saved,parsed_json:parsed};
}
export function documentReadingVersions(saved:OwnedSourceDocument) {
    return readingVersions(saved).map(({sourceHash,textHash})=>({sourceHash,textHash}));
}
