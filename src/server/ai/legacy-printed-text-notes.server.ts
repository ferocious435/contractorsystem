import 'server-only';
import {alignFragmentLines,fragmentValuesEqual,primaryFragmentReading,quoteOccurrences,type FragmentProof} from '@/utils/visual-fragment-contracts';
import {normalizeReadingTypography} from '@/utils/visual-source-response';
import type {ReadingUnit,VerifiedUnit} from '@/utils/visual-source-reading';
import {confirmedPrintedLines,sameParagraphStructure} from './visual-printed-rows.server';

export const unboundSourceNotePrefix='Unbound source uncertainty: ';
const caption=/^Во всплывающей подписи на аэрофотоснимке неразборчиво слово перед датой «([^»]+)»; обозначение «([^»]+)» прочитано неуверенно\.$/u;
const followingWord=/^В абзаце перед выдержкой слово после «([^»]+)» читается как «([^»]+)»; точное написание не вполне различимо\.$/u;
const wording=/^В мелком фрагменте пункта (\d+(?:\.\d+)+) неуверенно прочитаны формулировки («[^»]+»(?:, «[^»]+»)* и «[^»]+»)\.$/u;
const variants=/^В первой строке пункта (\d+(?:\.\d+)+) не вполне различимо, напечатано «([^»]+)» или «([^»]+)»\.$/u;
const once=(source:string,quote:string)=>quoteOccurrences(source,normalizeReadingTypography(quote))===1;

function wordAfter(text:string,quote:string):string|undefined {
    if(!once(text,quote))return;
    const escaped=normalizeReadingTypography(quote).replace(/[.*+?^${}()|[\]\\]/gu,'\\$&');
    const following=new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${escaped}\\s+([\\p{L}\\p{M}]+(?:["'][\\p{L}\\p{M}]+)*)`,'u');
    return normalizeReadingTypography(text).match(following)?.[1];
}

/** Exact compatibility rules for saved, free-text transcription notes.
 * Raw notes stay in the original views; other kinds of uncertainty still block the page. */
export function resolvedLegacyPrintedNotes(unit:ReadingUnit,base:VerifiedUnit,proofs:FragmentProof[],issues:string[]):string[] {
    const paragraphs=proofs.filter(proof=>proof.printedRows!==undefined&&typeof proof.value==='string');
    if(!paragraphs.length)return [];
    const primary=primaryFragmentReading(unit,base);
    if(!primary)return [];
    const primaryLines=primary.text.split(/\r?\n/u);
    const sourceReadings=base.views.flatMap(view=>view.confirmation?[view.reading,view.confirmation]:[view.reading]);
    const originals=new Set(sourceReadings.flatMap(reading=>reading.uncertainties));
    const projected=sourceReadings.map(reading=>{
        const lines=reading.text.split(/\r?\n/u);
        return lines.length===primaryLines.length?lines:alignFragmentLines(primary.text,reading.text).lines;
    });
    const provenText=proofs.filter(proof=>proof.target.address.kind==='line'&&typeof proof.value==='string');
    const clauses=(id:string)=>paragraphs.filter(proof=>typeof proof.value==='string'&&normalizeReadingTypography(proof.value).startsWith(id+' '));
    return issues.filter(issue=>issue.startsWith(unboundSourceNotePrefix)).map(issue=>issue.slice(unboundSourceNotePrefix.length)).filter(note=>{
        if(!originals.has(note))return false;
        const map=note.match(caption);
        if(map){
            const [,date,label]=map;
            return provenText.filter(proof=>{
                const text=normalizeReadingTypography(proof.value as string),end=normalizeReadingTypography(date);
                if(proof.target.address.kind!=='line'||!once(text,end)||!text.endsWith(end)||!/^\p{L}[\p{L}\p{M} -]*:\s*$/u.test(text.slice(0,text.length-end.length)))return false;
                const line=proof.target.address.line;
                return proof.target.anchors.some(anchor=>anchor.address.kind==='line'&&anchor.address.line===line-1&&fragmentValuesEqual(anchor.value,label)
                    &&proof.readings.every(reading=>reading.blocks.some(block=>block.id===anchor.id&&fragmentValuesEqual(block.value,label))));
            }).length===1;
        }
        const word=note.match(followingWord);
        if(word){
            const [,context,old]=word;
            const plain=(value:string)=>normalizeReadingTypography(value).replace(/["']/gu,'');
            return provenText.filter(proof=>{
                if(proof.target.address.kind!=='line')return false;
                const line=proof.target.address.line;
                const beforeClause=proof.target.anchors.some(anchor=>{
                    if(anchor.address.kind!=='line'||line>=anchor.address.line)return false;
                    const headingLine=anchor.address.line;
                    return paragraphs.some(paragraph=>paragraph.target.address.kind==='line'&&headingLine<paragraph.target.address.line
                        &&paragraph.target.anchors.some(block=>block.id===anchor.id&&fragmentValuesEqual(block.value,anchor.value)));
                });
                if(!beforeClause)return false;
                const after=wordAfter(proof.value as string,context);
                return after&&sameParagraphStructure(plain(old),plain(after))&&projected.some(lines=>{
                    const original=lines[line];
                    return original&&wordAfter(original,context)===normalizeReadingTypography(old);
                });
            }).length===1;
        }
        const quoted=note.match(wording);
        if(quoted){
            const candidates=clauses(quoted[1]);
            return candidates.length===1&&[...quoted[2].matchAll(/«([^»]+)»/gu)].every(([,quote])=>once(candidates[0].value as string,quote));
        }
        const alternative=note.match(variants);
        if(!alternative)return false;
        const candidates=clauses(alternative[1]);
        if(candidates.length!==1)return false;
        const [proof]=candidates;
        if(proof.target.address.kind!=='line')return false;
        const original=primaryLines[proof.target.address.line];
        const line=confirmedPrintedLines(proof.printedRows,original)?.[0];
        return Boolean(line&&alternative.slice(2).filter(quote=>once(line,quote)).length===1);
    });
}
