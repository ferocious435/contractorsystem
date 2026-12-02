import {createHash} from 'node:crypto';
import path from 'node:path';
import type {OfficeParserAST,OfficeContentNode,CellMetadata} from 'officeparser';
import type {ReadingLocation} from './visual-source-reading';
import {scalarProductReferences,type XlsxNativeRow} from './xlsx-row-evidence';

type PackageFile={path:string;content:Buffer};
type Relationship={type:string;target:string;external:boolean};
type SourceImage={bytes:Buffer;locations:ReadingLocation[];contextText:string};
const relNs='http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const sheetNs='http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const packageRelNs='http://schemas.openxmlformats.org/package/2006/relationships';
const threadedCommentNs='http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments';
const drawingNs='http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing';
const artNs='http://schemas.openxmlformats.org/drawingml/2006/main';
const maxNativeRowBytes=32*1024;
const digest=(value:Buffer)=>createHash('sha256').update(value).digest('hex');
const children=(node:Node):Element[]=>Array.from(node.childNodes).filter((child):child is Element=>child.nodeType===1);
function descendants(node:Node,predicate:(element:Element)=>boolean):Element[]{
    const result:Element[]=[],pending=children(node).reverse();
    while(pending.length){const element=pending.pop()!;if(predicate(element))result.push(element);pending.push(...children(element).reverse());}
    return result;
}
const relatedPart=(part:string)=>path.posix.join(path.posix.dirname(part),'_rels',path.posix.basename(part)+'.rels');
const cellPosition=(reference:string)=>{
    const match=/^([A-Z]{1,3})([1-9]\d*)$/.exec(reference);if(!match)return null;
    let col=0;for(const letter of match[1])col=col*26+letter.charCodeAt(0)-64;
    const row=Number(match[2]);return col<=16384&&row<=1048576?{col:col-1,row:row-1}:null;
};
type CellPosition = NonNullable<ReturnType<typeof cellPosition>>;
type CellRange = {from:CellPosition;to:CellPosition};
type NativeCell = XlsxNativeRow['cells'][number];
const sheetElement=(element:Element,name:string)=>element.namespaceURI===sheetNs&&element.localName===name;
const rowIndex=(value:string|null)=>value&&/^[1-9]\d{0,6}$/.test(value)&&Number(value)<=1048576?Number(value)-1:null;
const columnName=(col:number)=>{
    let index=col+1,letters='';while(index){letters=String.fromCharCode(65+(index-1)%26)+letters;index=Math.floor((index-1)/26);}
    return letters;
};
function cellRange(reference:string|null):CellRange|null {
    const parts=(reference||'').split(':'),from=cellPosition(parts[0]),to=cellPosition(parts[1]??parts[0]);
    return parts.length<=2&&from&&to&&from.row<=to.row&&from.col<=to.col?{from,to}:null;
}
const inRange=(position:CellPosition,range:CellRange)=>position.row>=range.from.row&&position.row<=range.to.row
    &&position.col>=range.from.col&&position.col<=range.to.col;
const plainText=(element:Element)=>Array.from(element.childNodes).every(node=>node.nodeType===3||node.nodeType===4)
    ?element.textContent||'':null;
const hasUnexpectedText=(element:Element)=>Array.from(element.childNodes).some(node=>(node.nodeType===3||node.nodeType===4)&&Boolean(node.textContent?.trim()));
const decodeSpreadsheetText=(text:string)=>text.replace(/_x([0-9a-f]{4})_/gi,(_,code:string)=>String.fromCharCode(parseInt(code,16)));

function spreadsheetString(element:Element):string|null {
    if(hasUnexpectedText(element))return null;
    const content=children(element);
    if(content.length===1&&sheetElement(content[0],'t')){
        const text=plainText(content[0]);
        return text===null?null:decodeSpreadsheetText(text);
    }
    let text='';
    for(const run of content){
        const parts=children(run),last=parts[parts.length-1];
        if(!sheetElement(run,'r')||hasUnexpectedText(run)||!last||!sheetElement(last,'t')||parts.length>2||parts.length===2&&!sheetElement(parts[0],'rPr'))return null;
        const value=plainText(last);
        if(value===null)return null;
        text+=decodeSpreadsheetText(value);
    }
    return content.length?text:null;
}
const numberLiteral=/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?$/;

/** Translate only local arithmetic formulas. Values always come from the target cell's own <v>. */
function arithmeticFormula(text:string,offset:CellPosition={col:0,row:0}):string|null {
    if(!text.trim()||text.length>8192)return null;
    const tokens=/(\$?)([A-Z]{1,3})(\$?)([1-9]\d*)|(?:\d+(?:\.\d*)?|\.\d+)(?:E[+-]?\d+)?|[+\-*/^()%]|[ \t]+/giy;
    let length=0,depth=0,expectOperand=true,translated='';
    for(const match of text.matchAll(tokens)){
        const [token,absoluteCol,letters,absoluteRow,row]=match;
        length+=token.length;
        if(/^[ \t]+$/.test(token)){translated+=token;continue;}
        if(letters||numberLiteral.test(token)){
            if(!expectOperand)return null;
            expectOperand=false;
            if(!letters){translated+=token;continue;}
            const position=cellPosition(letters.toUpperCase()+row);
            if(!position)return null;
            const col=position.col+(absoluteCol?0:offset.col),newRow=position.row+(absoluteRow?0:offset.row);
            if(col<0||col>=16384||newRow<0||newRow>=1048576)return null;
            translated+=absoluteCol+(col===position.col?letters:columnName(col))+absoluteRow+(newRow+1);
            continue;
        }
        if(token==='('){if(!expectOperand)return null;depth++;}
        else if(token===')'){if(expectOperand||depth===0)return null;depth--;}
        else if(token==='%'){if(expectOperand)return null;}
        else {
            if(expectOperand&&token!=='+'&&token!=='-')return null;
            expectOperand=true;
        }
        translated+=token;
    }
    return length===text.length&&depth===0&&!expectOperand?'='+translated:null;
}

type SharedFormula = {range:CellRange;expression:string};
const sharedIndex=(id:string|null)=>id&&/^(?:0|[1-9]\d{0,9})$/.test(id)&&Number(id)<=4294967295?id:null;

function readFormula(formula:Element,position:CellPosition,shared:Map<string,SharedFormula|null>):string|null {
    const text=plainText(formula),type=formula.getAttribute('t');
    if(text===null)return null;
    if(!type||type==='normal')return formula.hasAttribute('ref')||formula.hasAttribute('si')?null:arithmeticFormula(text);
    if(type!=='shared')return null;
    const id=sharedIndex(formula.getAttribute('si')),master=id?shared.get(id):null;
    if(!master||!inRange(position,master.range)||Boolean(text)!==formula.hasAttribute('ref'))return null;
    return arithmeticFormula(master.expression,{row:position.row-master.range.from.row,col:position.col-master.range.from.col});
}

function readNativeCell(cell:Element,position:CellPosition,strings:(index:number)=>string|null,
    shared:Map<string,SharedFormula|null>):NativeCell|null|undefined {
    const parts=children(cell),type=cell.getAttribute('t')||'n';
    if(cell.hasAttribute('cm')||cell.hasAttribute('vm')||cell.hasAttribute('ph')||hasUnexpectedText(cell)
        ||parts.some(element=>element.namespaceURI!==sheetNs||!['f','v','is'].includes(element.localName))
        ||new Set(parts.map(element=>element.localName)).size!==parts.length)return null;
    if(!parts.length&&type==='n')return undefined; // Styled blanks carry no value.
    const formula=parts.find(element=>element.localName==='f');
    const expression=formula?readFormula(formula,position,shared):undefined;
    const valueElement=parts.find(element=>element.localName==='v'),inline=parts.find(element=>element.localName==='is');
    const raw=valueElement?plainText(valueElement):null;
    const address=cell.getAttribute('r')!;
    if(formula&&type==='n'&&!inline&&(!valueElement||raw==='')&&children(formula).length===0
        &&Array.from(formula.attributes).every(attribute=>attribute.name==='t'&&attribute.value==='normal')){
        const text=plainText(formula),value=text===null?'':'='+text;
        if(scalarProductReferences(value))return {address,value,kind:'formula'};
    }
    if(formula&&!expression)return null;
    if(type==='inlineStr'&&!formula&&!valueElement&&inline){
        const value=spreadsheetString(inline);
        return value===null?null:{address,value,kind:'text'};
    }
    if(raw===null||inline)return null;
    const proof=expression?{formula:expression}:{};
    if(type==='s'&&!formula&&/^(?:0|[1-9]\d*)$/.test(raw)&&Number.isSafeInteger(Number(raw))){
        const value=strings(Number(raw));
        return value===null?null:{address,value,kind:'text'};
    }
    if(type==='str')return {address,value:decodeSpreadsheetText(raw),kind:'text',...proof};
    if(type==='b'&&(raw==='0'||raw==='1'))return {address,value:raw,kind:'boolean',...proof};
    if(type==='n'&&numberLiteral.test(raw)&&Number.isFinite(Number(raw)))return {address,value:raw,kind:'number',...proof};
    return null;
}

function extractNativeRows(doc:Document,sheet:string,strings:(index:number)=>string|null,rowAnnotations:CellRange[],drawingRanges:CellRange[],
    append:(evidence:XlsxNativeRow)=>void):void {
    const root=doc.documentElement;
    if(!sheetElement(root,'worksheet'))return;
    const grids=children(root).filter(element=>sheetElement(element,'sheetData'));
    if(grids.length!==1||hasUnexpectedText(grids[0]))return;
    const rows=children(grids[0]),shared=new Map<string,SharedFormula|null>();
    // Validate the full sheet coordinate map before emitting any row. A misplaced cell may claim another row's address.
    let previousRow=-1;
    for(const row of rows){
        const index=rowIndex(row.getAttribute('r'));
        if(!sheetElement(row,'row')||hasUnexpectedText(row)||index===null||index<=previousRow)return;
        previousRow=index;
        let previousColumn=-1;
        for(const cell of children(row)){
            const position=cellPosition(cell.getAttribute('r')||'');
            if(!sheetElement(cell,'c')||!position||position.row!==index||position.col<=previousColumn)return;
            previousColumn=position.col;
            for(const formula of children(cell).filter(element=>sheetElement(element,'f'))){
                if(!formula.hasAttribute('ref'))continue;
                const range=cellRange(formula.getAttribute('ref'));
                if(!range||range.from.row!==position.row||range.from.col!==position.col)return;
                if(formula.getAttribute('t')!=='shared'){rowAnnotations.push(range);continue;}
                const id=sharedIndex(formula.getAttribute('si')),expression=plainText(formula);
                if(id)shared.set(id,!shared.has(id)&&expression?{range,expression}:null);
            }
        }
    }
    rowAnnotations.sort((left,right)=>left.from.row-right.from.row);
    let annotationIndex=0;
    for(const row of rows){
        const rowNumber=Number(row.getAttribute('r'));
        while(rowAnnotations[annotationIndex]?.to.row<rowNumber-1)annotationIndex++;
        if(rowAnnotations[annotationIndex]?.from.row<=rowNumber-1)continue;
        const cells:NativeCell[]=[];
        let verified=true,rowLength=0;
        for(const cell of children(row)){
            const position=cellPosition(cell.getAttribute('r')!)!;
            const value=readNativeCell(cell,position,strings,shared);
            if(value===null||value&&drawingRanges.some(range=>inRange(position,range))){verified=false;break;}
            if(value){
                rowLength+=value.address.length+value.value.length+(value.formula?.length||0);
                if(rowLength>maxNativeRowBytes){verified=false;break;}
                cells.push(value);
            }
        }
        if(!verified||!cells.length)continue;
        const numericInputs=new Set(cells.filter(cell=>cell.kind==='number'&&!cell.formula).map(cell=>cell.address));
        // Keep uncached products only when every operand is a literal within this same physical row.
        if(cells.some(cell=>cell.kind==='formula'&&!scalarProductReferences(cell.value)?.every(ref=>numericInputs.has(ref))))continue;
        append({sheet,row:rowNumber,cells});
    }
}

function annotationRanges(doc:Document,part:string,relationships:Map<string,Relationship>,xml:(name:string)=>Document|null):CellRange[]|null {
    const ranges:CellRange[]=[];
    const mark=(element:Element)=>{
        const range=cellRange(element.getAttribute('ref'));
        if(range)ranges.push(range);
        return range!==null;
    };
    if(!descendants(doc,element=>sheetElement(element,'mergeCell')||sheetElement(element,'hyperlink')).every(mark))return null;
    for(const relation of relationships.values()){
        const type=relation.type.split('/').at(-1);
        if(type!=='comments'&&type!=='threadedComment')continue;
        const target=packageTarget(part,relation),root=target?xml(target)?.documentElement:null;
        if(type==='comments'){
            if(!root||!sheetElement(root,'comments'))return null;
            const lists=children(root).filter(element=>sheetElement(element,'commentList'));
            if(lists.length!==1||!children(lists[0]).every(element=>sheetElement(element,'comment')&&mark(element)))return null;
        }else{
            if(!root||root.namespaceURI!==threadedCommentNs||root.localName!=='ThreadedComments'
                ||!children(root).every(element=>element.namespaceURI===threadedCommentNs&&element.localName==='threadedComment'&&mark(element)))return null;
        }
    }
    return ranges;
}

/** An ordinary merge is readable only when its bounds, anchor and covered cells agree with the package. */
function checkedMergedCells(doc:Document,sheet:OfficeContentNode):{valid:boolean;ranges:string[]} {
    const elements=descendants(doc,element=>element.localName==='mergeCell'),rawCells=descendants(doc,element=>element.localName==='c');
    if(elements.length>10000||elements.length*rawCells.length>10_000_000)return {valid:false,ranges:[]};
    const cells=(sheet.children||[]).flatMap(row=>row.children||[]).filter(cell=>cell.type==='cell');
    const metadata=new Map(cells.map(cell=>{const meta=cell.metadata as CellMetadata;return [meta?.row+':'+meta?.col,meta];}));
    const ranges:Array<{ref:string;from:{col:number;row:number};to:{col:number;row:number}}>=[];
    for(const element of elements){
        const ref=element.getAttribute('ref')||'',parts=ref.split(':'),from=cellPosition(parts[0]),to=cellPosition(parts[1]||'');
        if(parts.length!==2||!from||!to||from.col>to.col||from.row>to.row||from.col===to.col&&from.row===to.row)return {valid:false,ranges:[]};
        if(ranges.some(range=>from.col<=range.to.col&&to.col>=range.from.col&&from.row<=range.to.row&&to.row>=range.from.row))return {valid:false,ranges:[]};
        const anchor=metadata.get(from.row+':'+from.col);
        if(!anchor||(anchor.colSpan||1)!==to.col-from.col+1||(anchor.rowSpan||1)!==to.row-from.row+1)return {valid:false,ranges:[]};
        for(const cell of rawCells){
            const position=cellPosition(cell.getAttribute('r')||'');if(!position)return {valid:false,ranges:[]};
            if(position.col<from.col||position.col>to.col||position.row<from.row||position.row>to.row||position.col===from.col&&position.row===from.row)continue;
            if(descendants(cell,node=>['v','t','f'].includes(node.localName)).some(node=>(node.textContent||'').trim()))return {valid:false,ranges:[]};
        }
        ranges.push({ref,from,to});
    }
    if(cells.some(cell=>{const meta=cell.metadata as CellMetadata;return ((meta?.colSpan||1)>1||(meta?.rowSpan||1)>1)&&!ranges.some(range=>range.from.row===meta.row&&range.from.col===meta.col);}))return {valid:false,ranges:[]};
    return {valid:true,ranges:ranges.map(range=>range.ref)};
}
function harmlessPictureMetadata(list:Element):boolean {
    if(list.namespaceURI!==artNs||list.localName!=='extLst')return false;
    const attrs=(element:Element)=>Array.from(element.attributes).filter(attribute=>attribute.namespaceURI!=='http://www.w3.org/2000/xmlns/');
    return children(list).every(extension=>{
        const leaves=children(extension),leaf=leaves[0],owner=list.parentNode as Element|null;
        if(extension.namespaceURI!==artNs||extension.localName!=='ext'||attrs(extension).some(attribute=>attribute.name!=='uri')
            ||leaves.length!==1||children(leaf).length||(leaf.textContent||'').trim())return false;
        const uri=(extension.getAttribute('uri')||'').toUpperCase();
        // Creation IDs identify the element, not its pixels: MS-ODRAWXML CT_CreationId.
        if(uri==='{FF2B5EF4-FFF2-40B4-BE49-F238E27FC236}'&&owner?.namespaceURI===drawingNs&&owner.localName==='cNvPr'
            &&leaf.namespaceURI==='http://schemas.microsoft.com/office/drawing/2014/main'&&leaf.localName==='creationId'){
            return attrs(leaf).every(attribute=>attribute.name==='id'&&/^\{[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\}$/i.test(attribute.value));
        }
        // DPI controls Office's display/compression preference; the source pixels are retained verbatim.
        return uri==='{28A0092B-C50C-407E-A947-70E740481C1C}'&&owner?.namespaceURI===artNs&&owner.localName==='blip'
            &&leaf.namespaceURI==='http://schemas.microsoft.com/office/drawing/2010/main'&&leaf.localName==='useLocalDpi'
            &&attrs(leaf).length===1&&attrs(leaf)[0].name==='val'&&['0','1','true','false'].includes(leaf.getAttribute('val')||'');
    });
}
function packageTarget(part:string,relationship:Relationship|undefined):string|null {
    if(!relationship||relationship.external||!relationship.target||/[\\\u0000-\u001f?#%]/u.test(relationship.target)
        ||/^[a-z][a-z\d+.-]*:/i.test(relationship.target)||relationship.target.startsWith('//'))return null;
    const target=path.posix.normalize(relationship.target.startsWith('/')?relationship.target.slice(1):path.posix.join(path.posix.dirname(part),relationship.target));
    return target.startsWith('xl/')?target:null;
}
function cellMarker(anchor:Element,name:string):string|undefined {
    const marker=children(anchor).find(element=>element.localName===name);
    if(!marker)return undefined;
    const values=children(marker),cols=values.filter(element=>element.localName==='col'),rows=values.filter(element=>element.localName==='row');
    if(cols.length!==1||rows.length!==1||!/^\d+$/.test(cols[0].textContent?.trim()||'')||!/^\d+$/.test(rows[0].textContent?.trim()||''))return undefined;
    const col=Number(cols[0].textContent),row=Number(rows[0].textContent);
    if(!Number.isSafeInteger(col)||col<0||col>16383||!Number.isSafeInteger(row)||row<0||row>1048575)return undefined;
    return columnName(col)+(row+1);
}

/** Read the cell grid and inventory drawings independently; never dereference an external link. */
export async function extractXlsxSource(file:Buffer):Promise<{nativeText:string;nativeRows:XlsxNativeRow[];images:SourceImage[];issues:string[]}> {
    const nodeModule=await import(/* webpackIgnore: true */ 'node:module');
    const entry=path.join(process.cwd(),'node_modules/officeparser/dist/index.js'),load=nodeModule.createRequire(path.join(process.cwd(),'package.json'));
    const {extractFiles}=load(path.join(path.dirname(entry),'utils/zipUtils.js')) as {
        extractFiles:(bytes:Buffer,filter:(name:string)=>boolean,limits:Record<string,number>)=>Promise<PackageFile[]>;
    };
    const parserRequire=nodeModule.createRequire(entry);
    const {DOMParser}=parserRequire('@xmldom/xmldom') as {
        DOMParser:new(options:{onError:()=>void})=>{parseFromString:(xml:string,type:'text/xml')=>Document};
    };
    const files=await extractFiles(file,()=>true,{maxUncompressedBytes:128*1024*1024,maxZipEntries:10000});
    const byPath=new Map<string,Buffer>(),issues:string[]=[],images:SourceImage[]=[],nativeRows:XlsxNativeRow[]=[];
    const usedParts=new Set<string>(),usedMedia=new Set<string>(),unverifiedXml=new Set<string>(),unverifiedRelationships=new Set<string>();
    const issue=(value:string)=>{if(!issues.includes(value))issues.push(value);};
    for(const entry of files){
        if(entry.path!==path.posix.normalize(entry.path)||entry.path.startsWith('/')||entry.path.startsWith('../')||entry.path.includes('\\')||byPath.has(entry.path))issue('XLSX_PACKAGE_PATH_UNVERIFIED');
        else byPath.set(entry.path,entry.content);
    }
    const xml=(part:string,recordIssues=true):Document|null=>{
        const invalid=(reason:string)=>{if(recordIssues)issue(part+':'+reason);return null;};
        const bytes=byPath.get(part);if(!bytes)return invalid('PART_MISSING');
        const text=bytes.toString('utf8');
        if(/<!\s*(?:DOCTYPE|ENTITY)\b/iu.test(text))return invalid('XML_DECLARATION_UNSUPPORTED');
        try{
            if(!Buffer.from(text,'utf8').equals(bytes))unverifiedXml.add(part);
            const parser=new DOMParser({onError:()=>{unverifiedXml.add(part);}});
            const doc=parser.parseFromString(text.charCodeAt(0)===0xFEFF?text.slice(1):text.trim(),'text/xml');
            if(!doc.documentElement||doc.getElementsByTagName('parsererror').length)throw Error('Invalid XML');
            return doc;
        }
        catch{return invalid('XML_INVALID');}
    };
    const verifiedXml=(part:string):Document|null=>{const doc=xml(part,false);return unverifiedXml.has(part)?null:doc;};
    const relationships=(part:string):Map<string,Relationship>=>{
        const name=relatedPart(part);if(!byPath.has(name))return new Map();
        const doc=xml(name),result=new Map<string,Relationship>();
        if(!doc||unverifiedXml.has(name)||doc.documentElement.namespaceURI!==packageRelNs||doc.documentElement.localName!=='Relationships')unverifiedRelationships.add(part);
        if(!doc)return result;
        for(const element of descendants(doc,element=>element.localName==='Relationship')){
            const id=element.getAttribute('Id')||'',mode=element.getAttribute('TargetMode')||'';
            if(element.parentNode!==doc.documentElement||element.namespaceURI!==packageRelNs||!['','Internal','External'].includes(mode))unverifiedRelationships.add(part);
            if(!id||result.has(id)){unverifiedRelationships.add(part);issue(name+':RELATIONSHIP_ID_UNVERIFIED');continue;}
            result.set(id,{target:element.getAttribute('Target')||'',type:element.getAttribute('Type')||'',external:mode.toLowerCase()==='external'});
        }
        return result;
    };
    const workbook=xml('xl/workbook.xml');if(!workbook)throw Error('XLSX_WORKBOOK_UNREADABLE');
    const workbookRels=relationships('xl/workbook.xml');
    const sheets=descendants(workbook,element=>element.localName==='sheet').map(element=>({name:element.getAttribute('name')||'',
        relationship:workbookRels.get(element.getAttributeNS(relNs,'id')||'')}));
    if(!sheets.length)issue('XLSX_SHEETS_MISSING');
    const workbookRoot=workbook.documentElement,sheetLists=children(workbookRoot).filter(element=>sheetElement(element,'sheets'));
    const sheetNodes=sheetLists.length===1?children(sheetLists[0]):[];
    const sheetIds=sheetNodes.map(node=>node.getAttribute('sheetId'));
    const internalParts=sheets.map(sheet=>packageTarget('xl/workbook.xml',sheet.relationship)).filter(Boolean);
    const packageRelationships=verifiedXml('_rels/.rels')?.documentElement;
    const workbookLinks=packageRelationships?.namespaceURI===packageRelNs&&packageRelationships.localName==='Relationships'
        ?children(packageRelationships).filter(element=>element.namespaceURI===packageRelNs&&element.localName==='Relationship'
            &&element.getAttribute('Type')===relNs+'/officeDocument'):[];
    const workbookLink=workbookLinks[0];
    const workbookTarget=workbookLinks.length===1&&workbookLink.getAttribute('Id')&&['','Internal'].includes(workbookLink.getAttribute('TargetMode')||'')
        ?packageTarget('',{type:relNs+'/officeDocument',target:workbookLink.getAttribute('Target')||'',external:false}):null;
    const workbookVerified=sheetElement(workbookRoot,'workbook')&&!unverifiedXml.has('xl/workbook.xml')&&!unverifiedRelationships.has('xl/workbook.xml')
        &&workbookTarget==='xl/workbook.xml'&&!issues.includes('XLSX_PACKAGE_PATH_UNVERIFIED')
        &&sheetNodes.length===sheets.length&&sheetNodes.every(element=>sheetElement(element,'sheet'))
        &&sheetIds.every(id=>sharedIndex(id)!==null&&id!=='0')&&new Set(sheetIds).size===sheetIds.length
        &&new Set(sheets.map(sheet=>sheet.name.toLowerCase())).size===sheets.length&&new Set(internalParts).size===internalParts.length;
    let readSharedString:(index:number)=>string|null=()=>null;
    const stringRels=[...workbookRels.values()].filter(relation=>relation.type===relNs+'/sharedStrings');
    const stringsPart=stringRels.length===1?packageTarget('xl/workbook.xml',stringRels[0]):null;
    if(workbookVerified&&stringsPart&&byPath.has(stringsPart)){
        const root=verifiedXml(stringsPart)?.documentElement;
        if(root&&sheetElement(root,'sst')){
            const entries=children(root);
            if(entries.every((entry,index)=>sheetElement(entry,'si')||index===entries.length-1&&sheetElement(entry,'extLst'))){
                const decoded=new Map<number,string|null>();
                readSharedString=index=>{
                    const entry=entries[index];
                    if(!entry||!sheetElement(entry,'si'))return null;
                    if(!decoded.has(index))decoded.set(index,spreadsheetString(entry));
                    return decoded.get(index)??null;
                };
            }
        }
    }
    let remainingEvidenceBytes=1024*1024;
    const appendNativeRow=(row:XlsxNativeRow)=>{
        const bytes=Buffer.byteLength(JSON.stringify(row))+1;
        if(bytes<=maxNativeRowBytes&&bytes<=remainingEvidenceBytes){nativeRows.push(row);remainingEvidenceBytes-=bytes;}
    };

    const {OfficeParser}=await import('officeparser');
    const ast=await OfficeParser.parseOffice(file,{fileType:'xlsx',ocr:false,extractAttachments:false,newlineDelimiter:'\n'}) as OfficeParserAST;
    const nativeSheets=ast.content.filter(node=>node.type==='sheet');
    let gridSafe=nativeSheets.length===sheets.length,columns=0,rows=0;const mergeNotes:string[]=[];
    for(const [index,sheet] of nativeSheets.entries()){
        if(sheet.metadata?.sheetName!==sheets[index]?.name)issue('XLSX_SHEET_ORDER_UNVERIFIED');
        const part=packageTarget('xl/workbook.xml',sheets[index]?.relationship),doc=part?xml(part):null;
        const merges=doc?checkedMergedCells(doc,sheet):{valid:false,ranges:[]};
        if(!merges.valid)issue('XLSX_CELL_ANNOTATION_OR_MERGE_UNVERIFIED');
        else if(merges.ranges.length)mergeNotes.push(JSON.stringify(sheets[index]?.name)+': '+merges.ranges.join(', '));
        for(const row of sheet.children||[]){
            if(row.type!=='row'){gridSafe=false;continue;}rows++;let previous=-1;
            for(const cell of row.children||[]){
                const meta=cell.metadata as CellMetadata|undefined;
                if(cell.type!=='cell'||!meta||!Number.isSafeInteger(meta.col)||!Number.isSafeInteger(meta.row)
                    ||meta.col!<0||meta.col!>16383||meta.row!<0||meta.row!>1048575||meta.col!<=previous)gridSafe=false;
                previous=meta?.col??previous;columns=Math.max(columns,previous+1);
                if(cell.comments?.length)issue('XLSX_CELL_ANNOTATION_OR_MERGE_UNVERIFIED');
            }
        }
    }
    if(columns*rows>1_000_000+file.length*16)gridSafe=false;
    if(!gridSafe)issue('XLSX_CELL_GRID_UNVERIFIED');
    // CSV's span skip omits physical empty columns. The range is recorded separately;
    // emit each anchor at its original coordinate without changing any source bytes.
    const native=gridSafe?await ast.to('csv',{renderMetadata:false,csvConfig:{columnDelimiter:'\t',mergeSheets:true},onNode:node=>{
        if(node.type==='cell'&&node.metadata&&(node.metadata as CellMetadata).colSpan)(node.metadata as CellMetadata).colSpan=1;
    }})
        :await ast.to('text',{textConfig:{preserveLayout:true}});
    let nativeText=String(native.value||'');
    if(mergeNotes.length)nativeText='# Merged cells: '+mergeNotes.join('; ')+'\n'+nativeText;
    if(nativeSheets.length===1)nativeText='# Sheet: '+JSON.stringify(sheets[0]?.name||'Sheet1')+'\n'+nativeText;
    for(const warning of ast.warnings||[])issue('PARSER:'+warning.code);
    for(const message of native.messages||[])issue('XLSX_NATIVE_EXPORT:'+String(message));

    const byHash=new Map<string,SourceImage>();
    for(const sheet of sheets){
        const part=packageTarget('xl/workbook.xml',sheet.relationship);
        if(!part||!/^xl\/worksheets\/[^/]+\.xml$/.test(part)||!sheet.relationship?.type.endsWith('/worksheet')){issue('XLSX_WORKSHEET_LINK_UNVERIFIED');continue;}
        usedParts.add(part);const doc=xml(part);if(!doc)continue;
        const sheetRels=relationships(part);
        let drawingCoverage=true;
        const drawingRanges:CellRange[]=[];
        // Nearby cell context belongs to this sheet, never another sheet or a model's interpretation.
        const nativeSheet=nativeSheets.find(node=>node.metadata?.sheetName===sheet.name);
        const contextRows=(nativeSheet?.children||[]).filter(node=>node.type==='row');
        const context=(cellRange:string|undefined)=>{
            const row=Number(cellRange?.match(/\d+/)?.[0]||1)-1;
            const nearby=contextRows.filter(node=>Math.abs(((node.children?.[0]?.metadata as CellMetadata|undefined)?.row??0)-row)<=4);
            return '# Sheet: '+JSON.stringify(sheet.name)+'\n'+nearby.map(node=>(node.children||[]).map(cell=>cell.text||cell.children?.map(child=>child.text||'').join('')||'').join('\t')).join('\n');
        };
        for(const node of descendants(doc,element=>['drawing','legacyDrawing','legacyDrawingHF','picture','oleObject','control','extLst'].includes(element.localName))){
            if(node.localName!=='drawing'){issue(part+':UNSUPPORTED_'+node.localName.toUpperCase());continue;}
            const relation=sheetRels.get(node.getAttributeNS(relNs,'id')||''),drawing=packageTarget(part,relation);
            if(!drawing||!/^xl\/drawings\/[^/]+\.xml$/.test(drawing)||!relation?.type.endsWith('/drawing')){drawingCoverage=false;issue(part+':DRAWING_LINK_UNVERIFIED');continue;}
            usedParts.add(drawing);const drawingDoc=xml(drawing);if(!drawingDoc){drawingCoverage=false;continue;}
            if(unverifiedXml.has(drawing))drawingCoverage=false;
            const drawingRels=relationships(drawing),root=drawingDoc.documentElement;
            if(root.namespaceURI!==drawingNs||root.localName!=='wsDr'){drawingCoverage=false;issue(drawing+':DRAWING_FORMAT_UNSUPPORTED');continue;}
            let occurrence=0;
            for(const anchor of children(root)){
                if(anchor.namespaceURI!==drawingNs||!['twoCellAnchor','oneCellAnchor','absoluteAnchor'].includes(anchor.localName)){drawingCoverage=false;issue(drawing+':UNSUPPORTED_DRAWING_OBJECT');continue;}
                const from=cellMarker(anchor,'from'),to=cellMarker(anchor,'to'),cellRange=from?(to?from+':'+to:from):undefined;
                if(anchor.localName==='twoCellAnchor'&&from&&to){
                    const first=cellPosition(from)!,last=cellPosition(to)!;
                    const end=children(anchor).find(element=>element.localName==='to');
                    const offsets=end?children(end):[];
                    // Zero end offset is a boundary before the addressed cell begins.
                    if(offsets.some(element=>element.localName==='rowOff'&&/^0+$/.test(element.textContent||''))&&last.row>first.row)last.row--;
                    if(offsets.some(element=>element.localName==='colOff'&&/^0+$/.test(element.textContent||''))&&last.col>first.col)last.col--;
                    if(first.row<=last.row&&first.col<=last.col)drawingRanges.push({from:first,to:last});
                    else drawingCoverage=false;
                }else drawingCoverage=false;
                if(anchor.localName!=='absoluteAnchor'&&(!from||anchor.localName==='twoCellAnchor'&&!to))issue(drawing+':IMAGE_CELL_UNVERIFIED');
                const objects=children(anchor).filter(element=>!['from','to','pos','ext','clientData'].includes(element.localName));
                for(const object of objects){
                    if(object.namespaceURI!==drawingNs||object.localName!=='pic'){issue(drawing+':UNSUPPORTED_DRAWING_OBJECT');continue;}
                    const reference=descendants(object,element=>element.namespaceURI===artNs&&element.localName==='blip');
                    if(reference.length!==1){issue(drawing+':PICTURE_REFERENCE_UNVERIFIED');continue;}
                    const link=reference[0].getAttributeNS(relNs,'embed')||reference[0].getAttributeNS(relNs,'link')||'',imageRel=drawingRels.get(link),resource=packageTarget(drawing,imageRel);
                    const location:ReadingLocation={part,anchor:part+'#'+path.posix.basename(drawing)+':'+(++occurrence),sheet:sheet.name,mediaName:resource||link||'missing-resource',...(cellRange?{cellRange}:{})};
                    if(!resource||!/^xl\/media\/[^/]+$/.test(resource)||!imageRel?.type.endsWith('/image')){issue(location.anchor+':IMAGE_LINK_UNVERIFIED');continue;}
                    usedMedia.add(resource);
                    const transform=descendants(object,element=>['srcRect','fillRect'].includes(element.localName)&&Array.from(element.attributes).some(attribute=>Number(attribute.value)!==0)
                        ||element.localName==='xfrm'&&['rot','flipH','flipV'].some(name=>element.hasAttribute(name)&&!['0','false'].includes(element.getAttribute(name)||''))
                        ||element.localName==='prstGeom'&&element.getAttribute('prst')!=='rect'||element.localName==='custGeom'
                        ||element.namespaceURI===artNs&&(element.localName==='tile'
                            ||['effectLst','effectDag'].includes(element.localName)&&children(element).length>0
                            ||element.localName==='blip'&&children(element).some(child=>child.localName!=='extLst'||!harmlessPictureMetadata(child)))
                        ||element.localName==='extLst'&&!harmlessPictureMetadata(element));
                    if(transform.length){issue(location.anchor+':IMAGE_TRANSFORM_UNVERIFIED');continue;}
                    const bytes=byPath.get(resource);if(!bytes?.length){issue(location.anchor+':IMAGE_MISSING_OR_EMPTY');continue;}
                    const hash=digest(bytes);let image=byHash.get(hash);
                    if(!image){image={bytes,locations:[],contextText:''};byHash.set(hash,image);images.push(image);}
                    image.locations.push(location);image.contextText+='\n'+context(cellRange);
                }
            }
        }
        if(workbookVerified&&sheet.name&&sheet.relationship?.type===relNs+'/worksheet'&&!unverifiedXml.has(part)
            &&!unverifiedRelationships.has(part)&&drawingCoverage){
            const annotations=annotationRanges(doc,part,sheetRels,verifiedXml);
            if(annotations)extractNativeRows(doc,sheet.name,readSharedString,annotations,drawingRanges,appendNativeRow);
        }
    }
    for(const name of byPath.keys()){
        if(/^xl\/media\//.test(name)&&!usedMedia.has(name))issue(name+':IMAGE_NOT_BOUND_TO_SHEET');
        if(/^xl\/(?:drawings\/|worksheets\/)[^/]+\.(?:xml|vml)$/.test(name)&&!usedParts.has(name))issue(name+':PART_NOT_BOUND_TO_WORKBOOK');
        if(/^xl\/(?:charts\/|embeddings\/|externalLinks\/|threadedComments\/|comments\d*\.xml$|richData\/)/.test(name))issue(name+':UNSUPPORTED_CONTENT');
    }
    return {nativeText,nativeRows,images,issues};
}
