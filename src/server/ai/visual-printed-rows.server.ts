import 'server-only';
import {createHash} from 'node:crypto';
import sharp from 'sharp';
import {record} from './contracts';
import {fragmentValuesEqual} from '@/utils/visual-fragment-contracts';
import {validReadingHash,type RenderedView} from '@/utils/visual-source-reading';
import {normalizeReadingTypography} from '@/utils/visual-source-response';

const rowCountLimit=12;
type PrintedImage=Pick<RenderedView,'bytes'|'sha256'>;
export const printedRowsSchema={type:'object',additionalProperties:false,required:['lines','uncertainties'],properties:{
    lines:{type:'array',items:{type:'string'}},uncertainties:{type:'array',items:{type:'string'}},
}};

/** Horizontal whitespace separates the physical rows of a one-column scan. */
export async function renderPrintedRows(image:RenderedView):Promise<PrintedImage[]> {
    if(image.width<200||image.height<80)return [];
    const input=sharp(image.bytes,{limitInputPixels:16_000_000}).flatten({background:'#fff'}).greyscale();
    const {data,info}=await input.clone().raw().toBuffer({resolveWithObject:true});
    const {width,height}=info,minimum=Math.max(6,Math.ceil(width*0.0075));
    const bands:Array<{start:number;end:number}>=[];
    for(let y=0;y<height;y++){
        let ink=0;
        for(let x=0;x<width;x++)if(data[y*width+x]<175)ink++;
        if(ink<minimum)continue;
        const previous=bands.at(-1);
        if(previous&&y-previous.end<=5)previous.end=y;
        else bands.push({start:y,end:y});
    }
    if(bands.length<3||bands.length>rowCountLimit||bands.some(({start,end})=>start<3||end>=height-3||end-start<7))return [];
    return Promise.all(bands.map(async({start,end},i)=>{
        const previous=bands[i-1],next=bands[i+1];
        const top=Math.max(start-7,previous?Math.ceil((previous.end+start)/2):0);
        const bottom=Math.min(end+8,next?Math.ceil((next.start+end)/2):height);
        const bytes=await input.clone().extract({left:0,top,width,height:bottom-top})
            .normalise().sharpen().extend({top:18,bottom:18,left:12,right:12,background:'#fff'}).png().toBuffer();
        return {bytes,sha256:createHash('sha256').update(bytes).digest('hex')};
    }));
}

/** Divide a packed line at a visible word gap, then enlarge each half. */
export async function enlargePrintedRow(image:PrintedImage,sourceText:string):Promise<PrintedImage[]> {
    const input=sharp(image.bytes,{limitInputPixels:16_000_000}).greyscale();
    const {data,info:{width,height}}=await input.clone().raw().toBuffer({resolveWithObject:true});
    const gaps:Array<{start:number;end:number}>=[];
    let left=width,right=0,start=0;
    for(let x=0;x<width;x++){
        let ink=false;
        for(let y=0;y<height;y++)if(data[y*width+x]<170){ink=true;break;}
        if(!ink)continue;
        if(x-start>=10)gaps.push({start,end:x});
        left=Math.min(left,x);right=x+1;start=x+1;
    }
    if(right<=left)return [];
    const span=right-left,middle=(left+right)/2,mid=(gap:{start:number;end:number})=>(gap.start+gap.end)/2;
    const seam=gaps.filter(gap=>mid(gap)>left+span*.3&&mid(gap)<left+span*.7)
        .sort((first,second)=>Math.abs(mid(first)-middle)-Math.abs(mid(second)-middle))[0];
    const cut=seam&&Math.floor(mid(seam));
    const ranges=cut?[[left-6,cut],[cut,right+6]]:[[left-6,right+6]];
    const firstLetter=sourceText.match(/\p{L}/u)?.[0]??'';
    if(/[\p{Script=Hebrew}\p{Script=Arabic}]/u.test(firstLetter))ranges.reverse();
    return Promise.all(ranges.map(async([from,to])=>{
        const x=Math.max(0,from),length=Math.min(width,to)-x;
        const bytes=await input.clone().extract({left:x,top:0,width:length,height})
            .resize({width:Math.min(2048,length*2)}).extend({top:12,bottom:12,left:10,right:10,background:'#fff'}).png().toBuffer();
        return {bytes,sha256:createHash('sha256').update(bytes).digest('hex')};
    }));
}

function printedLines(raw:unknown,count:number):string[]|null {
    if(typeof raw!=='string'||Buffer.byteLength(raw)>65_536)return null;
    try{
        const result:unknown=JSON.parse(raw);
        if(!record(result)||Object.keys(result).some(key=>key!=='lines'&&key!=='uncertainties')
            ||!Array.isArray(result.uncertainties)||result.uncertainties.length||!Array.isArray(result.lines)||result.lines.length!==count
            ||!result.lines.every(line=>typeof line==='string'&&line.trim()&&!/[\r\n]/u.test(line)))return null;
        return result.lines.map(line=>line.trim());
    }catch{return null;}
}

const printedTokens=(text:string)=>normalizeReadingTypography(text).match(/[\p{L}\p{M}\p{N}]+|[^\s"']/gu)??[];

export function checkPrintedRows(value:unknown,original:string):{first:string[];recheck:number[];agreed:Array<Array<string|null>>}|null {
    if(!record(value)||Object.keys(value).some(key=>!['hashes','raw','recheck'].includes(key))
        ||!Array.isArray(value.hashes)||value.hashes.length<3||value.hashes.length>rowCountLimit||!value.hashes.every(validReadingHash)
        ||new Set(value.hashes).size!==value.hashes.length||!Array.isArray(value.raw)||value.raw.length!==2)return null;
    const first=printedLines(value.raw[0],value.hashes.length),second=printedLines(value.raw[1],value.hashes.length);
    if(!first||!second)return null;
    const originalTokens=printedTokens(original),recheck:number[]=[],agreed:Array<Array<string|null>>=[];
    let offset=0;
    for(const [index,line] of first.entries()){
        const left=printedTokens(line),right=printedTokens(second[index]);
        if(left.length!==right.length||!left.length)return null;
        if(!fragmentValuesEqual(line,second[index])||left.some((word,i)=>word!==originalTokens[offset+i]))recheck.push(index);
        agreed.push(left.map((word,i)=>word===right[i]&&word===originalTokens[offset+i]?word:null));
        offset+=left.length;
    }
    return offset===originalTokens.length?{first,recheck,agreed}:null;
}

export function confirmedPrintedLines(value:unknown,original:string):string[]|null {
    const reading=checkPrintedRows(value,original);
    if(!reading||!record(value))return null;
    const {first,recheck,agreed}=reading;
    if(!recheck.length)return value.recheck===undefined?first:null;
    const detail=value.recheck;
    if(!record(detail)||Object.keys(detail).some(key=>!['counts','hashes','raw'].includes(key))
        ||!Array.isArray(detail.counts)||detail.counts.length!==recheck.length||!detail.counts.every(count=>count===1||count===2)
        ||!Array.isArray(detail.raw)||detail.raw.length!==2||!Array.isArray(detail.hashes)||!detail.hashes.every(validReadingHash))return null;
    const total=detail.counts.reduce((sum,count)=>sum+count,0);
    if(detail.hashes.length!==total)return null;
    const one=printedLines(detail.raw[0],total),two=printedLines(detail.raw[1],total);
    if(!one||!two||!fragmentValuesEqual(one,two))return null;
    let offset=0;
    for(const [index,row] of recheck.entries()){
        const count=detail.counts[index],updated=one.slice(offset,offset+count).join(' ');
        const words=printedTokens(updated);
        if(words.length!==agreed[row].length||agreed[row].some((word,i)=>word!==null&&word!==words[i]))return null;
        first[row]=updated;
        offset+=count;
    }
    return sameParagraphStructure(original,first.join(' '))?first:null;
}

function nearWord(old:string,updated:string):boolean {
    if(old===updated)return true;
    if(Math.min(old.length,updated.length)<3||Math.abs(old.length-updated.length)>1||![old,updated].every(word=>/^\p{L}+$/u.test(word)))return false;
    const first=[old,updated].sort((a,b)=>a.length-b.length)[0],second=first===old?updated:old;
    let index=0;
    while(index<first.length&&first[index]===second[index])index++;
    return first.slice(index+Number(first.length===second.length))===second.slice(index+1);
}

/** Preserve the paragraph's sequence and numbers while allowing observed glyph repairs. */
export function sameParagraphStructure(original:string,recovered:string):boolean {
    const before=printedTokens(original),after=printedTokens(recovered);
    return before.length===after.length&&before.every((token,i)=>nearWord(token,after[i]));
}
