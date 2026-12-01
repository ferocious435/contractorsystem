import 'server-only';
import {createHash} from 'node:crypto';
import {record,validUuid} from './contracts';
import {checkPrintedRows,confirmedPrintedLines,enlargePrintedRow,renderPrintedRows} from './visual-printed-rows.server';
import {resolvedLegacyPrintedNotes,unboundSourceNotePrefix} from './legacy-printed-text-notes.server';
import {readingUnitInputHash,retainedReadingUnit,unitReadingLiteral} from './visual-reading-cache.server';
import {validReadingRect,validReadingHash,type ReadingScope,type ReadingUnit,type RenderedView,type VerifiedUnit} from '@/utils/visual-source-reading';
import {normalizeReadingTypography} from '@/utils/visual-source-response';
import {readEstimateItemCode} from '@/utils/verified-estimate';
import {findPositionedDifference,confirmPositionedReading,matchingPrintedWitnesses} from '@/server/documents/pdf-positioned-text.server';
import {agreedEstimateHeader,alignFragmentLines,ESTIMATE_CONTEXT_REASON,STAGED_ESTIMATE_REASON,fragmentAddressKey,fragmentBlocks,fragmentValuesEqual,planFragmentTargets,primaryFragmentReading,uncertaintyQuote,quoteOccurrences,
    type FragmentAttempt,type FragmentProof,type FragmentResponse,type FragmentTarget,type FragmentValue,type FragmentRenderer} from '@/utils/visual-fragment-contracts';

const digest=(value:string|Uint8Array)=>createHash('sha256').update(value).digest('hex');
const textAnchorKey=(text:string)=>normalizeReadingTypography(text).replace(/(?<=\p{L})\s+(?=[,.;!?])/gu,'');
function sameAnchorText(first:FragmentValue,second:FragmentValue):boolean {
    return typeof first==='string'&&typeof second==='string'
        ?textAnchorKey(first)===textAnchorKey(second)
        :fragmentValuesEqual(first,second);
}
function boundFocusImage(value:unknown,region:import('@/utils/visual-source-reading').Rect):boolean {
    if(!record(value)||typeof value.id!=='string'||!validReadingHash(value.sha256)||!Number.isSafeInteger(value.width)||!Number.isSafeInteger(value.height)
        ||Number(value.width)<1||Number(value.height)<1||Number(value.width)*Number(value.height)>16_000_000||!validReadingRect(value.rect))return false;
    const r=value.rect;
    return r.x>=region.x-1e-9&&r.y>=region.y-1e-9&&r.x+r.width<=region.x+region.width+1e-9&&r.y+r.height<=region.y+region.height+1e-9
        &&r.width*r.height<region.width*region.height;
}
export async function verifyFragmentFocus(proof:Pick<FragmentAttempt,'target'|'rect'|'focusImage'>,unit:ReadingUnit,render:FragmentRenderer):Promise<boolean> {
    if(proof.focusImage===undefined)return true;
    if(proof.target.address.kind!=='line'||!boundFocusImage(proof.focusImage,proof.rect))return false;
    const focus=await render(unit,proof.focusImage.rect);
    return Boolean(focus&&digest(focus.bytes)===focus.sha256&&canonicalFragmentJson({...focus,bytes:undefined})===canonicalFragmentJson(proof.focusImage));
}
export function canonicalFragmentJson(value:unknown):string {
    const sort=(v:unknown):unknown=>Array.isArray(v)?v.map(sort):record(v)?Object.fromEntries(Object.keys(v).sort().map(key=>[key,sort(v[key])])):v;
    return JSON.stringify(sort(value));
}
export const fragmentBaseHash=(base:VerifiedUnit)=>digest(canonicalFragmentJson(base.views));
export const fragmentProofsHash=(proofs:FragmentProof[])=>digest(canonicalFragmentJson(proofs));
function validBase(unit:ReadingUnit,base:VerifiedUnit) {
    const reading=primaryFragmentReading(unit,base);if(!reading)return false;
    const literal=unitReadingLiteral(reading);
    const original={...base};delete original.composition;
    return Boolean(retainedReadingUnit({...original,complete:false,text:literal,textHash:digest(literal),tables:reading.tables,
        uncertainties:['Numeric or source verification failed: retained fragment base']},unit));
}
function response(value:unknown,target:FragmentTarget):FragmentResponse|null {
    if(!record(value)||Object.keys(value).some(k=>!['targetId','blocks','uncertainties'].includes(k))||value.targetId!==target.id
        ||!Array.isArray(value.blocks)||value.blocks.length!==target.anchors.length+1||!Array.isArray(value.uncertainties)||value.uncertainties.length)return null;
    const expected=[...target.anchors,{id:target.id,address:target.address}];const seen=new Set<string>();
    for(let i=0;i<value.blocks.length;i++){
        const b=value.blocks[i];if(!record(b)||Object.keys(b).some(k=>!['id','value'].includes(k))||typeof b.id!=='string'||seen.has(b.id))return null;
        const block=expected.find(e=>e.id===b.id);if(!block)return null;seen.add(b.id);
        if(block.address.kind==='line'?typeof b.value!=='string':!Array.isArray(b.value)||!b.value.every(cell=>typeof cell==='string'))return null;
        for(const previous of value.blocks.slice(0,i)){
            if(!record(previous))return null;const a=expected.find(e=>e.id===previous.id)!.address,c=block.address;
            if(a.kind==='line'&&c.kind==='line'&&a.line>=c.line||a.kind==='table-row'&&c.kind==='table-row'&&a.table===c.table&&a.row>=c.row)return null;
        }
    }
    const parsed=value as unknown as FragmentResponse;
    if(target.reason===STAGED_ESTIMATE_REASON){
        const footer=target.anchors.at(-1);
        const block=parsed.blocks.find(block=>block.id===footer?.id);
        if(block&&footer&&Array.isArray(block.value)&&Array.isArray(footer.value)){
            const cells=block.value.filter(cell=>cell.trim());
            const labelPosition=(cell:string)=>/\p{Script=Hebrew}/u.test(cell)?cell.replace(/^\s*:\s*/u,'').replace(/:\s*$/u,''):cell;
            block.value=cells.map(cell=>{
                const matches=(footer.value as string[]).filter(expected=>fragmentValuesEqual(labelPosition(cell),labelPosition(expected)));
                return matches.length===1?matches[0]:cell;
            });
        }
    }
    const blocks=new Map(parsed.blocks.map(block=>[block.id,block.value]));
    const exact=(anchor:FragmentTarget['anchors'][number])=>sameAnchorText(blocks.get(anchor.id)!,anchor.value);
    if(target.anchors.every(exact))return parsed;
    if(target.address.kind!=='table-row')return null;

    const table=target.address.table,row=blocks.get(target.id);
    if(!Array.isArray(row)||row.length<2)return null;
    let directionConfirmed=false;
    for(const anchor of target.anchors){
        if(anchor.address.kind==='line'){
            if(!exact(anchor))return null;
            continue;
        }
        const cells=blocks.get(anchor.id);
        if((target.reason!==STAGED_ESTIMATE_REASON&&(anchor.address.table!==table||Array.isArray(cells)&&cells.length!==row.length))||!Array.isArray(cells)
            ||!fragmentValuesEqual(cells.toReversed(),anchor.value))return null;
        if(!exact(anchor))directionConfirmed=true;
    }
    if(!directionConfirmed)return null;
    return {...parsed,blocks:parsed.blocks.map(block=>Array.isArray(block.value)
        ?{...block,value:block.value.toReversed()}:block)};
}
const normalizedFragmentText=(text:string)=>normalizeReadingTypography(text).replace(/\s*\)\s*,/gu,'),');
function preservesAgreedText(chosen:string,source:string[]):boolean {
    const values=source.map(normalizedFragmentText),value=normalizedFragmentText(chosen);
    if(values.every(v=>v===values[0]))return value===values[0];
    const numberCounts=values.map(v=>(v.match(/\p{N}+/gu)??[]).length);
    if(numberCounts.every(n=>n===numberCounts[0])&&(value.match(/\p{N}+/gu)??[]).length!==numberCounts[0])return false;
    const words=values.map(v=>v.trim().split(/\s+/u)),result=value.trim().split(/\s+/u);
    if(words.every(w=>w.length===words[0].length)){
        if(result.length!==words[0].length)return false;
        if(words[0].some((word,i)=>words.every(w=>w[i]===word)&&result[i]!==word))return false;
    }else if(!values.includes(value))return false;
    return true;
}
export function preservesAgreedContent(chosen:FragmentValue,base:VerifiedUnit,target:FragmentTarget,unit:ReadingUnit, allowCodeWrap=false):boolean {
    const primary=primaryFragmentReading(unit,base);
    const readings=base.views.flatMap(p=>[p.reading,...(p.confirmation?[p.confirmation]:[])]);
    const values=readings.map(r=>target.address.kind==='line'&&primary&&r.text.split(/\r?\n/u).length!==primary.text.split(/\r?\n/u).length
        ?alignFragmentLines(primary.text,r.text).lines[target.address.line]??undefined:fragmentBlocks(r).find(b=>fragmentAddressKey(b.address)===fragmentAddressKey(target.address))?.value);
    if(typeof chosen==='string')return values.every(v=>typeof v==='string')&&preservesAgreedText(chosen,values as string[]);
    if (!values.every(v => Array.isArray(v) && v.length === chosen.length)) return false;
    const header = allowCodeWrap && primary && target.address.kind === 'table-row'
        ? agreedEstimateHeader(primary.tables, target.address.table, readings) : null;
    return chosen.every((cell, i) => {
        const observed = (values as string[][]).map(row => row[i]);
        if (header && target.address.kind === 'table-row' && target.address.row > header.row &&
            i === header.columns.item && observed.some(value => /\d[ \t]*\r?\n[ \t]*\d/u.test(value))) {
            const code = readEstimateItemCode(cell);
            return code !== null && observed.some(value => readEstimateItemCode(value) === code);
        }
        return preservesAgreedText(cell, observed);
    });
}
/** Only a single explicitly uncertain word may change, with all other text and cells fixed. */
export function uncertainCorrection(base:VerifiedUnit,unit:ReadingUnit,target:FragmentTarget,chosen:FragmentValue):FragmentValue|null {
    const primary=primaryFragmentReading(unit,base);if(!primary)return null;
    const original=fragmentBlocks(primary).find(b=>fragmentAddressKey(b.address)===fragmentAddressKey(target.address))?.value;
    if(original===undefined||typeof original!==typeof chosen)return null;
    const oldCells=typeof original==='string'?[original]:original,newCells=typeof chosen==='string'?[chosen]:chosen;
    if(oldCells.length!==newCells.length)return null;
    const different=oldCells.flatMap((v,i)=>normalizeReadingTypography(v)===normalizeReadingTypography(newCells[i])?[]:[i]);if(different.length!==1)return null;
    const cell=different[0],old=normalizeReadingTypography(oldCells[cell]),now=normalizeReadingTypography(newCells[cell]);
    const readings=base.views.flatMap(p=>p.confirmation?[p.reading,p.confirmation]:[]);
    if(readings.length!==base.views.length*2||readings.length<2)return null;
    const possible=readings[0].uncertainties.map(uncertaintyQuote).filter((q):q is string=>Boolean(q)&&/^[\p{L}\p{M}]+$/u.test(q!)&&quoteOccurrences(old,q!)===1);
    if(possible.length!==1)return null;const quote=possible[0];let offset=-1,start=0;
    for(;;){const i=old.indexOf(quote,start);if(i<0)break;const end=i+quote.length;
        if((i===0||!/[\p{L}\p{M}\p{N}]/u.test(old[i-1]))&&(end===old.length||!/[\p{L}\p{M}\p{N}]/u.test(old[end]))){offset=i;break;}start=i+quote.length;
    }
    if(offset<0)return null;const prefix=old.slice(0,offset),suffix=old.slice(offset+quote.length);
    if(!now.startsWith(prefix)||!now.endsWith(suffix)||now.length<=prefix.length+suffix.length)return null;
    const replacement=now.slice(prefix.length,now.length-suffix.length);if(!/^[\p{L}\p{M}]+$/u.test(replacement)||replacement===quote)return null;
    for(const r of readings){
        if(!r.uncertainties.some(note=>uncertaintyQuote(note)===quote)||quoteOccurrences(r.visualDescription,quote)>0)return null;
        if(fragmentBlocks(r).reduce((n,b)=>n+(typeof b.value==='string'?[b.value]:b.value).reduce((c,v)=>c+quoteOccurrences(v,quote),0),0)!==1)return null;
        const value=target.address.kind==='line'&&r.text.split(/\r?\n/u).length!==primary.text.split(/\r?\n/u).length
            ?alignFragmentLines(primary.text,r.text).lines[target.address.line]:fragmentBlocks(r).find(b=>fragmentAddressKey(b.address)===fragmentAddressKey(target.address))?.value;
        if(value===null||value===undefined||!fragmentValuesEqual(value,original))return null;
    }
    return original;
}
function sameWitnessText(a:FragmentValue,b:FragmentValue):boolean {
    if(fragmentValuesEqual(a,b))return true;
    // A space touching a closing bracket before a comma does not move the
    // comma or bracket. Keep every word boundary, number, sign and raw answer.
    const key=normalizedFragmentText;
    if(typeof a==='string'||typeof b==='string')return typeof a==='string'&&typeof b==='string'&&key(a)===key(b);
    return a.length===b.length&&a.every((s,i)=>key(s)===key(b[i]));
}
export function stagedTextWitness(values:[FragmentValue,FragmentValue],base:VerifiedUnit,target:FragmentTarget,unit:ReadingUnit) {
    const address=target.address,[first,second]=values;
    if(target.reason!==STAGED_ESTIMATE_REASON||address.kind!=='table-row'||!Array.isArray(first)||!Array.isArray(second)||first.length!==second.length)return null;
    const primary=primaryFragmentReading(unit,base);
    const readings=base.views.flatMap(view=>view.confirmation?[view.reading,view.confirmation]:[view.reading]);
    const columns=primary&&agreedEstimateHeader(primary.tables,address.table,readings)?.columns;
    if(!columns?.stages)return null;
    const differences=first.flatMap((text,index)=>fragmentValuesEqual(text,second[index])?[]:[index]);
    if(!differences.length||differences.some(index=>(index!==columns.description&&index!==columns.stages?.workDescription)
        ||[first[index],second[index]].some(text=>!/^\s*[\p{Script=Hebrew}\p{M}]+(?:\s+[\p{Script=Hebrew}\p{M}]+)*\s*$/u.test(text))))return null;
    const choice=values.findIndex(value=>Array.isArray(value)&&differences.every(index=>readings.every(reading=>
        fragmentValuesEqual(value[index],reading.tables[address.table][address.row][index]))));
    return choice<0?null:{choice:choice as 0|1,differences};
}
export function attemptReadings(raw:[string,string],target:FragmentTarget){
    try{
        const first=response(JSON.parse(raw[0]),target),second=response(JSON.parse(raw[1]),target);
        if(!first||!second||first.blocks.some((b,i)=>b.id!==second.blocks[i].id||b.id!==target.id&&!sameAnchorText(b.value,second.blocks[i].value)))return null;
        return {readings:[first,second] as [FragmentResponse,FragmentResponse],values:[first,second].map(r=>r.blocks.find(b=>b.id===target.id)!.value) as [FragmentValue,FragmentValue]};
    }catch{return null;}
}
/** Checks persisted witnesses; physical bytes are checked by verifyFragmentProof at creation/re-render. */
export function verifyStoredFragmentProof(value:unknown,scope:ReadingScope,unit:ReadingUnit,base:VerifiedUnit,target:FragmentTarget):FragmentProof|null {
    try{
        if(!record(value)||value.version!=='visual-fragment-proof-v1'||!record(value.scope)||!record(value.image)||!record(value.createdBy)
            ||!validUuid(value.createdBy.jobId)||!Number.isSafeInteger(value.createdBy.profileRevision)||Number(value.createdBy.profileRevision)<1
            ||canonicalFragmentJson(value.scope)!==canonicalFragmentJson(scope)||value.unitId!==unit.id||value.inputHash!==readingUnitInputHash(unit)
            ||value.baseEvidenceHash!==fragmentBaseHash(base)||canonicalFragmentJson(value.target)!==canonicalFragmentJson(target)
            ||!validReadingRect(value.rect)||!validReadingRect(value.image.rect)||canonicalFragmentJson(value.rect)!==canonicalFragmentJson(value.image.rect)
            ||!validReadingHash(value.image.sha256)||typeof value.image.id!=='string'||!Number.isSafeInteger(value.image.width)||Number(value.image.width)<=0
            ||!Number.isSafeInteger(value.image.height)||Number(value.image.height)<=0||Number(value.image.width)*Number(value.image.height)>16_000_000
            ||value.focusImage!==undefined&&(target.address.kind!=='line'||!boundFocusImage(value.focusImage,value.rect))
            ||!Array.isArray(value.raw)||value.raw.length!==2||!value.raw.every(r=>typeof r==='string'&&Buffer.byteLength(r)<=4*1024*1024)
            ||!Array.isArray(value.readings)||value.readings.length!==2||!validBase(unit,base))return null;
        const planned=planFragmentTargets(unit,base).targets.find(t=>t.id===target.id);
        if(!planned||canonicalFragmentJson(planned)!==canonicalFragmentJson(target))return null;
        const pair=attemptReadings(value.raw as [string,string],target);
        if(!pair||canonicalFragmentJson(pair.readings)!==canonicalFragmentJson(value.readings))return null;
        const original=primaryFragmentReading(unit,base)!;
        const targetValue=fragmentBlocks(original).find(b=>fragmentAddressKey(b.address)===fragmentAddressKey(target.address))?.value;
        let choice=0,correctionAccepted=false,printedValue:string|null=null;
        if(value.printedRows!==undefined){
            if(unit.kind!=='PDF_PAGE'||target.address.kind!=='line'||!value.focusImage||value.positioned!==undefined||value.correction!==undefined
                ||typeof targetValue!=='string'||!pair.values.every(v=>typeof v==='string'))return null;
            printedValue=confirmedPrintedLines(value.printedRows,targetValue)?.join(' ')??null;
            if(!printedValue)return null;
        }else if(value.correction!==undefined){
            if(value.positioned!==undefined||!sameWitnessText(...pair.values))return null;
            const witness=(value as unknown as FragmentProof).correction!,old=uncertainCorrection(base,unit,target,pair.values[0]);
            if(!old||!witness?.match?.line||!validReadingRect(witness.match.line.rect)||!validReadingHash(witness.image?.sha256)
                ||canonicalFragmentJson(witness.image.rect)!==canonicalFragmentJson(witness.match.line.rect)||typeof witness.raw!=='string'||Buffer.byteLength(witness.raw)>65536)return null;
            const match=findPositionedDifference(old,pair.values[0],[witness.match.line],value.rect);
            if(!match||match.choice!==1||canonicalFragmentJson(match)!==canonicalFragmentJson(witness.match)
                ||!matchingPrintedWitnesses(match,pair.values[0],pair.values)||!confirmPositionedReading(match,JSON.parse(witness.raw)))return null;
            correctionAccepted=true;
        }else if(value.positioned!==undefined){
            const witness=(value as unknown as FragmentProof).positioned!;
            if(!witness?.match?.line||!validReadingRect(witness.match.line.rect)||!validReadingHash(witness.image?.sha256)
                ||canonicalFragmentJson(witness.image.rect)!==canonicalFragmentJson(witness.match.line.rect))return null;
            const match=findPositionedDifference(...pair.values,[witness.match.line],value.rect);
            if(!match||canonicalFragmentJson(match)!==canonicalFragmentJson(witness.match))return null;
            if(witness.support){
                const s=witness.support,box=s.rect,r=match.line.rect;
                if(witness.raw!==undefined||!validUuid(s.createdBy?.jobId)||s.createdBy.jobId===value.createdBy.jobId
                    ||!Number.isSafeInteger(s.createdBy.profileRevision)||s.createdBy.profileRevision<1
                    ||canonicalFragmentJson(s.scope)!==canonicalFragmentJson(scope)||s.inputHash!==value.inputHash||s.unitId!==unit.id||canonicalFragmentJson(s.target)!==canonicalFragmentJson(target)
                    ||!validReadingRect(box)||canonicalFragmentJson(s.image?.rect)!==canonicalFragmentJson(box)||!validReadingHash(s.image.sha256)
                    ||r.x<box.x||r.y<box.y||r.x+r.width>box.x+box.width||r.y+r.height>box.y+box.height
                    ||!Array.isArray(s.raw)||s.raw.length!==2||!s.raw.every(raw=>typeof raw==='string'&&Buffer.byteLength(raw)<=4*1024*1024))return null;
                const both=attemptReadings(s.raw,target);
                if(!both||!matchingPrintedWitnesses(match,pair.values[match.choice],both.values))return null;
            }else if(typeof witness.raw!=='string'||Buffer.byteLength(witness.raw)>65536||!confirmPositionedReading(match,JSON.parse(witness.raw)))return null;
            choice=match.choice;
        }else if(!sameWitnessText(...pair.values)){
            const staged=stagedTextWitness(pair.values,base,target,unit);
            if(!staged)return null;
            choice=staged.choice;
        }
        const chosen=printedValue??pair.values[choice];
        if(chosen===undefined||targetValue===undefined||canonicalFragmentJson(chosen)!==canonicalFragmentJson(value.value)
            ||typeof chosen!==typeof targetValue||Array.isArray(chosen)&&(!Array.isArray(targetValue)||chosen.length!==targetValue.length)
            ||printedValue===null&&!correctionAccepted&&!preservesAgreedContent(chosen,base,target,unit,value.positioned===undefined))return null;
        return structuredClone(value) as unknown as FragmentProof;
    }catch{return null;}
}
export function verifyFragmentProof(value:unknown,scope:ReadingScope,unit:ReadingUnit,base:VerifiedUnit,target:FragmentTarget,image:RenderedView):FragmentProof|null {
    const proof=verifyStoredFragmentProof(value,scope,unit,base,target);
    if(!proof||digest(image.bytes)!==image.sha256||canonicalFragmentJson(proof.image)!==canonicalFragmentJson({...image,bytes:undefined}))return null;
    return proof;
}
export function composeFragmentReading(unit:ReadingUnit,base:VerifiedUnit,proofs:FragmentProof[],scope:ReadingScope):VerifiedUnit {
    const plan=planFragmentTargets(unit,base),reading=primaryFragmentReading(unit,base),issues=[...plan.issues],accepted:FragmentProof[]=[],seen=new Set<string>();
    if(!validBase(unit,base))issues.push('Fragment source evidence is invalid');
    for(const proof of proofs){
        const target=plan.targets.find(t=>t.id===proof.target?.id),checked=target&&verifyStoredFragmentProof(proof,scope,unit,base,target);
        if(!checked||seen.has(checked.target.id)){issues.push('Fragment proof is invalid or repeated');continue;}
        seen.add(checked.target.id);accepted.push(checked);
    }
    if(!reading)return {...structuredClone(base),complete:false,uncertainties:[...issues,'Fragment base reading is absent']};
    const assembled=structuredClone(reading),lines=assembled.text.split(/\r?\n/u);
    for(const proof of accepted){const a=proof.target.address;if(a.kind==='line')lines[a.line]=proof.value as string;else assembled.tables[a.table][a.row]=[...(proof.value as string[])];}
    assembled.text=lines.join('\n');const text=unitReadingLiteral(assembled);
    // Extra estimate evidence is useful on a partial page but does not block
    // page completion or change the required targets in a saved reading.
    const pending=plan.targets.filter(t=>t.reason!==ESTIMATE_CONTEXT_REASON&&t.reason!==STAGED_ESTIMATE_REASON&&!seen.has(t.id));
    if(!text.trim()&&!base.visualDescription.trim())issues.push('Fragment reading has no source content');
    const resolved=resolvedLegacyPrintedNotes(unit,base,accepted,issues);
    const unresolved=issues.filter(issue=>!resolved.some(note=>issue===unboundSourceNotePrefix+note));
    const uncertainties=[...new Set([...unresolved,...pending.map(t=>'Fragment pending: '+t.id)])];
    return {...structuredClone(base),text,textHash:digest(text),tables:assembled.tables,complete:uncertainties.length===0,uncertainties,
        composition:{version:'visual-fragment-assembly-v1',baseEvidenceHash:fragmentBaseHash(base),evidenceHash:fragmentProofsHash(accepted),proofs:accepted,pending,issues:[...new Set(unresolved)],
            ...(resolved.length?{resolvedSourceUncertainties:resolved}:{})}};
}

/** Rebuild the authoritative transcript from the immutable source pair and witnesses. */
export function retainedFragmentComposition(value:unknown,unit:ReadingUnit,scope?:ReadingScope):VerifiedUnit|null {
    try{
        if(!scope||!record(value)||!record(value.composition)||value.composition.version!=='visual-fragment-assembly-v1'
            ||!Array.isArray(value.composition.proofs)||!Array.isArray(value.composition.issues)||!Array.isArray(value.composition.pending))return null;
        const saved=value as unknown as VerifiedUnit,rebuilt=composeFragmentReading(unit,saved,saved.composition!.proofs,scope),composition=saved.composition!;
        if(!validBase(unit,saved)||!rebuilt.composition||composition.baseEvidenceHash!==rebuilt.composition.baseEvidenceHash
            ||composition.evidenceHash!==rebuilt.composition.evidenceHash||canonicalFragmentJson(composition.proofs)!==canonicalFragmentJson(rebuilt.composition.proofs)
            ||canonicalFragmentJson(composition.resolvedSourceUncertainties)!==canonicalFragmentJson(rebuilt.composition.resolvedSourceUncertainties)
            ||canonicalFragmentJson(composition.pending)!==canonicalFragmentJson(rebuilt.composition.pending))return null;
        const extra=composition.issues.filter(note=>!rebuilt.composition!.issues.includes(note));
        if(extra.some(note=>typeof note!=='string'||!note.startsWith('Fragment check failed: '))||extra.length&&!composition.pending.length)return null;
        const issues=[...new Set([...rebuilt.composition.issues,...extra])],uncertainties=[...new Set([...rebuilt.uncertainties,...extra])];
        if(canonicalFragmentJson(composition.issues)!==canonicalFragmentJson(issues)||canonicalFragmentJson(saved.uncertainties)!==canonicalFragmentJson(uncertainties)
            ||saved.text!==rebuilt.text||saved.textHash!==rebuilt.textHash||canonicalFragmentJson(saved.tables)!==canonicalFragmentJson(rebuilt.tables)
            ||saved.complete!==(rebuilt.complete&&!extra.length))return null;
        return structuredClone(saved);
    }catch{return null;}
}

export async function verifyFragmentImages(value:VerifiedUnit,unit:ReadingUnit,scope:ReadingScope,render:FragmentRenderer):Promise<boolean> {
    const saved=retainedFragmentComposition(value,unit,scope);if(!saved)return false;
    for(const proof of saved.composition!.proofs){const image=await render(unit,proof.rect);if(!image||!verifyFragmentProof(proof,scope,unit,saved,proof.target,image)||!await verifyPositionedImage(proof,unit,render,saved))return false;}
    return true;
}
export async function verifyPositionedImage(proof:FragmentProof,unit:ReadingUnit,render:FragmentRenderer,base?:VerifiedUnit):Promise<boolean>{
    if(proof.printedRows&&proof.focusImage){
        const focus=await render(unit,proof.focusImage.rect);
        if(!focus||digest(focus.bytes)!==proof.focusImage.sha256
            ||canonicalFragmentJson({...focus,bytes:undefined})!==canonicalFragmentJson(proof.focusImage))return false;
        const rows=await renderPrintedRows(focus);
        if(canonicalFragmentJson(rows.map(row=>row.sha256))!==canonicalFragmentJson(proof.printedRows.hashes))return false;
        const details=proof.printedRows.recheck;
        if(!details)return true;
        const primary=base&&primaryFragmentReading(unit,base),address=proof.target.address;
        if(!primary||address.kind!=='line')return false;
        const checked=checkPrintedRows(proof.printedRows,primary.text.split(/\r?\n/u)[address.line]);
        if(!checked)return false;
        const pieces=await Promise.all(checked.recheck.map(index=>enlargePrintedRow(rows[index],checked.first[index])));
        return canonicalFragmentJson(pieces.map(row=>row.length))===canonicalFragmentJson(details.counts)
            &&canonicalFragmentJson(pieces.flat().map(piece=>piece.sha256))===canonicalFragmentJson(details.hashes);
    }
    if(!await verifyFragmentFocus(proof,unit,render))return false;
    if(proof.target.reason===STAGED_ESTIMATE_REASON){
        const address=proof.target.address;
        if(!base||address.kind!=='table-row'||!Array.isArray(proof.value))return false;
        const readings=base.views.flatMap(view=>view.confirmation?[view.reading,view.confirmation]:[view.reading]);
        const primary=primaryFragmentReading(unit,base);
        const header=primary&&agreedEstimateHeader(primary.tables,address.table,readings);
        if(!header?.columns.stages)return false;
        const column=header.columns.item;
        const codes=[...new Set(readings.map(reading=>readEstimateItemCode(reading.tables[address.table][address.row][column])))];
        const selected=readEstimateItemCode(proof.value[column]);
        const pair=attemptReadings(proof.raw,proof.target);
        if(!pair||!selected||!codes.includes(selected))return false;
        const textWitness=stagedTextWitness(pair.values,base,proof.target,unit);
        if(codes.length===1&&!textWitness)return true;
        const lines=await render.positionedLines?.(unit);
        if(!lines)return false;
        if(codes.length!==1){
            if(codes.length!==2||!codes[0]||!codes[1])return false;
            const match=findPositionedDifference(codes[0],codes[1],lines,proof.rect);
            if(!match||codes[match.choice]!==selected)return false;
        }
        if(textWitness){
            const row=lines.filter(line=>fragmentValuesEqual(line.text,selected));
            if(row.length!==1)return false;
            const selectedRow=proof.value;
            const position=row[0].rect,region=proof.rect;
            for(const index of textWitness.differences){
                const matches=lines.filter(({text,rect})=>fragmentValuesEqual(text,selectedRow[index])
                    &&Math.abs(rect.y-position.y)<Math.max(rect.height,position.height));
                if(matches.length!==1)return false;
                const {rect}=matches[0];
                if(rect.x<region.x||rect.x+rect.width>region.x+region.width||rect.y<region.y||rect.y+rect.height>region.y+region.height)return false;
            }
        }
    }
    const correction=proof.correction;
    if(correction){
        const pair=attemptReadings(proof.raw,proof.target),lines=await render.positionedLines?.(unit);
        const baseValue=base?uncertainCorrection(base,unit,proof.target,pair?.values[0] as FragmentValue):null;
        if(!pair||!lines||!baseValue)return false;
        const match=findPositionedDifference(baseValue,pair.values[0],lines,proof.rect);
        if(canonicalFragmentJson(match)!==canonicalFragmentJson(correction.match))return false;
        const image=await render(unit,correction.match.line.rect);
        return Boolean(image&&digest(image.bytes)===image.sha256&&canonicalFragmentJson({...image,bytes:undefined})===canonicalFragmentJson(correction.image));
    }
    const witness=proof.positioned;if(!witness)return true;
    const pair=attemptReadings(proof.raw,proof.target);
    const lines=await render.positionedLines?.(unit);
    if(!pair||!lines)return false;
    const match=findPositionedDifference(...pair.values,lines,proof.rect);
    if(canonicalFragmentJson(match)!==canonicalFragmentJson(witness.match))return false;
    if(witness.support){
        const supporting=await render(unit,witness.support.rect);
        if(!supporting||digest(supporting.bytes)!==supporting.sha256||canonicalFragmentJson({...supporting,bytes:undefined})!==canonicalFragmentJson(witness.support.image)
            ||!await verifyFragmentFocus(witness.support,unit,render))return false;
    }
    const image=await render(unit,witness.match.line.rect);
    return Boolean(image&&digest(image.bytes)===image.sha256&&canonicalFragmentJson({...image,bytes:undefined})===canonicalFragmentJson(witness.image));
}
