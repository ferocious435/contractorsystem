import test from 'node:test';import assert from 'node:assert/strict';import {createRequire} from 'node:module';
const require=createRequire(import.meta.url),{zipSync,strToU8}=createRequire(require.resolve('officeparser'))('fflate');
const {prepareDocumentAnalysisInput}=await import('../src/utils/document-text-extraction.ts');
const {extractXlsxSource}=await import('../src/utils/xlsx-source-extraction.ts');
const {buildXlsxSourceManifest}=await import('../src/utils/xlsx-source-manifest.ts');
const {selectXlsxBoqLine,renderXlsxBoqLine}=await import('../src/utils/consultant-xlsx-boq.ts');
const ns='http://schemas.openxmlformats.org/spreadsheetml/2006/main',rel='http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const escaped=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;');
const row=(n,cells)=>'<row r="'+n+'">'+cells.map(([ref,value])=>'<c r="'+ref+'" t="inlineStr"><is><t xml:space="preserve">'+escaped(value)+'</t></is></c>').join('')+'</row>';
function workbook(sheets,parts={}){const files={
 '[Content_Types].xml':'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'+sheets.map((_,i)=>'<Override PartName="/xl/worksheets/sheet'+(i+1)+'.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('')+'</Types>',
 '_rels/.rels':'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="'+rel+'/officeDocument" Target="xl/workbook.xml"/></Relationships>',
 'xl/workbook.xml':'<workbook xmlns="'+ns+'" xmlns:r="'+rel+'"><sheets>'+sheets.map((s,i)=>'<sheet name="'+escaped(s.name)+'" sheetId="'+(i+1)+'" r:id="rId'+(i+1)+'"/>').join('')+'</sheets></workbook>',
 'xl/_rels/workbook.xml.rels':'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+sheets.map((_,i)=>'<Relationship Id="rId'+(i+1)+'" Type="'+rel+'/worksheet" Target="worksheets/sheet'+(i+1)+'.xml"/>').join('')+'</Relationships>',
 ...Object.fromEntries(sheets.map((s,i)=>['xl/worksheets/sheet'+(i+1)+'.xml','<worksheet xmlns="'+ns+'"><sheetData>'+s.rows.join('')+'</sheetData></worksheet>'])),...parts
 };return Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([name,value])=>[name,typeof value==='string'?strToU8(value):value]))));}
function records(text){const rows=[];let cells=[],cell='',quoted=false;for(let i=0;i<text.length;i++){const ch=text[i];if(ch==='"'){if(quoted&&text[i+1]==='"'){cell+='"';i++;}else quoted=!quoted;}else if(ch==='\t'&&!quoted){cells.push(cell);cell='';}else if(ch==='\n'&&!quoted){cells.push(cell.replace(/\r$/,''));rows.push(cells);cells=[];cell='';}else cell+=ch;}if(cell||cells.length){cells.push(cell);rows.push(cells);}assert.equal(quoted,false);return rows.filter(r=>r.some(v=>v!=='')&&!r[0].startsWith('#'));}
test('native spreadsheet reading preserves empty quantity and price columns',async()=>{
 const bytes=workbook([{name:'Quantities',rows:[row(1,[['A1','Item'],['B1','Quantity'],['C1','Unit price'],['D1','Total']]),row(2,[['A2','Gate'],['C2','1,234.50'],['D2','1.234,50']]),row(3,[['A3','Pipe'],['B3','2'],['D3','50']])]}]),before=Buffer.from(bytes);
 const result=await prepareDocumentAnalysisInput(bytes,'synthetic.xlsx');assert.equal(result.kind,'text');
 assert.deepEqual(records(result.extractedText),[['Item','Quantity','Unit price','Total'],['Gate','','1,234.50','1.234,50'],['Pipe','2','','50']]);assert.ok(!result.requiresReview);assert.deepEqual(bytes,before);
});
test('native spreadsheet reading keeps the names and rows of every worksheet',async()=>{
 const result=await prepareDocumentAnalysisInput(workbook([{name:'Measured quantities',rows:[row(1,[['A1','Gate'],['C1','4']])]},{name:'Agreed prices',rows:[row(1,[['A1','Gate'],['C1','25']])]}]),'synthetic.xlsx');
 assert.match(result.extractedText,/Measured quantities/);assert.match(result.extractedText,/Agreed prices/);assert.deepEqual(records(result.extractedText),[['Gate','','4'],['Gate','','25']]);
});
test('a single worksheet retains its draft qualifier in the saved source text',async()=>{
 const result=await prepareDocumentAnalysisInput(workbook([{name:'DRAFT - review only',rows:[row(1,[['A1','Gate'],['C1','25']])]}]),'synthetic.xlsx');
 assert.match(result.extractedText,/DRAFT - review only/);assert.deepEqual(records(result.extractedText),[['Gate','','25']]);
});
test('the complete spreadsheet remains saved when only the model context is shortened',async()=>{
 const rows=Array.from({length:1800},(_,i)=>row(i+1,[['A'+(i+1),'Line '+i+' '+('source detail '.repeat(12))],['C'+(i+1),i===1799?'FINAL_SOURCE_ROW':'value '+i]]));
 const result=await prepareDocumentAnalysisInput(workbook([{name:'Long source',rows}]),'synthetic.xlsx');
 assert.ok(result.extractedText.includes('FINAL_SOURCE_ROW'));assert.ok(!result.aiText.includes('FINAL_SOURCE_ROW'));assert.equal(result.wasTruncated,true);assert.equal(records(result.extractedText).length,1800);
 assert.equal(records(result.extractedText)[1799][1],'');assert.equal(records(result.extractedText)[1799][2],'FINAL_SOURCE_ROW');
});
test('a spreadsheet with a column outside the file-format bounds stays unverified',async()=>{
 const result=await prepareDocumentAnalysisInput(workbook([{name:'Unverified layout',rows:[row(1,[['XFE1','Unverified far-column value']])]}]),'synthetic.xlsx');
 assert.equal(result.requiresReview,true);assert.ok(result.extractedText.includes('Unverified far-column value'));
});
test('spreadsheet drawings are not certified by a text-only cell export',async()=>{
 const result=await prepareDocumentAnalysisInput(workbook([{name:'Cells and drawing',rows:[row(1,[['A1','See the attached diagram']])]}],{'xl/drawings/drawing1.xml':'<drawing xmlns="urn:synthetic">Unread drawing</drawing>'}),'synthetic.xlsx');
 assert.equal(result.requiresReview,true);assert.ok(result.extractedText.includes('See the attached diagram'));
});

const rels=entries=>'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+entries.map(([id,type,target,external])=>
 `<Relationship Id="${id}" Type="${rel}/${type}" Target="${target}"${external?' TargetMode="External"':''}/>`).join('')+'</Relationships>';
const sheetXml=(rows,tail='')=>`<worksheet xmlns="${ns}" xmlns:r="${rel}"><sheetData>${rows.join('')}</sheetData>${tail}</worksheet>`;

test('row evidence preserves XML coordinates, cell types and saved formula caches',async()=>{
 const bytes=workbook([{name:'Quantities',rows:[]}],{
  'xl/_rels/workbook.xml.rels':rels([['rId1','worksheet','worksheets/sheet1.xml'],['strings','sharedStrings','sharedStrings.xml']]),
  'xl/sharedStrings.xml':`<sst xmlns="${ns}"><si><r><t xml:space="preserve">Gate </t></r><r><t>type &amp; notes</t></r></si></sst>`,
  'xl/worksheets/sheet1.xml':sheetXml([
   '<row r="6"><c r="A6" t="s"><v>0</v></c><c r="B6" s="0"/><c r="C6"><v>2</v></c><c r="D6" t="b"><v>1</v></c><c r="E6"><f t="shared" si="3" ref="E6:E9">+$C6*$C$6</f><v>4</v></c></row>',
   '<row r="9"><c r="C9"><v>5.2500</v></c><c r="E9"><f t="shared" si="3"/><v>10.5</v></c></row>',
  ]),
 });
 const result=await buildXlsxSourceManifest(bytes);
 assert.equal(result.nativeVerification.version,'xlsx-source-v3');
 assert.deepEqual(result.nativeVerification.rows,[
  {sheet:'Quantities',row:6,cells:[
   {address:'A6',value:'Gate type & notes',kind:'text'},
   {address:'C6',value:'2',kind:'number'},
   {address:'D6',value:'1',kind:'boolean'},
   {address:'E6',value:'4',kind:'number',formula:'=+$C6*$C$6'},
  ]},
  {sheet:'Quantities',row:9,cells:[
   {address:'C9',value:'5.2500',kind:'number'},
   {address:'E9',value:'10.5',kind:'number',formula:'=+$C9*$C$6'},
  ]},
 ]);
});

test('row evidence excludes error cells and unusable formula caches',async()=>{
 const bytes=workbook([{name:'Quantities',rows:[]}],{
  'xl/worksheets/sheet1.xml':sheetXml([
   row(1,[['A1','Verified row']]),
   '<row r="2"><c r="A2"><f>2+3</f></c></row>',
   '<row r="3"><c r="A3" t="e"><f>1/0</f><v>#DIV/0!</v></c></row>',
   '<row r="4"><c r="A4"><f>[1]Sheet1!A1+3</f><v>5</v></c></row>',
   '<row r="5"><c r="A5"><f t="shared" si="7"/><v>5</v></c></row>',
   '<row r="6"><c r="A6"><f t="array" ref="A6:A7">5</f><v>5</v></c></row>',
   '<row r="7"><c r="A7"><v>5</v></c></row>',
  ]),
 });
 const result=await extractXlsxSource(bytes);
 assert.deepEqual(result.nativeRows,[{sheet:'Quantities',row:1,cells:[{address:'A1',value:'Verified row',kind:'text'}]}]);
});


test('a bill of quantities keeps literal inputs and an uncached scalar product distinct',async()=>{
 const bytes=workbook([{name:'Quantities',rows:[]}],{
  'xl/worksheets/sheet1.xml':sheetXml([
   '<row r="9"><c r="D9"><v>2100</v></c><c r="E9"><v>210</v></c><c r="F9"><f>MMULT(D9,E9)</f></c></row>',
   '<row r="10"><c r="D10"><v>2100</v></c><c r="E10"><v>210</v></c><c r="F10"><f>D10*E10</f><v/></c></row>',
   '<row r="11"><c r="D11"><v>1</v></c><c r="E11"><v>2</v></c><c r="F11"><f>MMULT(D10,E11)</f></c></row>',
   '<row r="12"><c r="D12"><f>1+1</f><v>2</v></c><c r="E12"><v>3</v></c><c r="F12"><f>D12*E12</f></c></row>',
   '<row r="13"><c r="D13"><v>1</v></c><c r="E13"><v>2</v></c><c r="F13" t="e"><f>D13*E13</f><v>#VALUE!</v></c></row>',
  ]),
 });
 const result=await extractXlsxSource(bytes);
 assert.deepEqual(result.nativeRows.map(row=>row.row),[9,10]);
 assert.deepEqual(result.nativeRows[0].cells,[
  {address:'D9',value:'2100',kind:'number'},
  {address:'E9',value:'210',kind:'number'},
  {address:'F9',value:'=MMULT(D9,E9)',kind:'formula'},
 ]);
 assert.deepEqual(result.nativeRows[1].cells.at(-1),{address:'F10',value:'=D10*E10',kind:'formula'});
});


test('a uniquely named bill-of-quantities item can price literal cells without a cached total',async()=>{
 const header=['סעיף','תאור',"יח'",'כמות','מחיר','סה"כ'];
 const rows=[
  row(5,header.map((text,i)=>[String.fromCharCode(65+i)+'5',text])),
  row(9,[['A9','01.02.0085'],['B9','משטח בטון בעובי 12 ס"מ'],['C9','מ"ר']]).replace('</row>',
   '<c r="D9"><v>2100</v></c><c r="E9"><v>210</v></c><c r="F9"><f>MMULT(D9,E9)</f></c></row>'),
 ];
 const {nativeRows,nativeText}=await extractXlsxSource(workbook([{name:'חוזה',rows}]));
 const question='מה המחיר בסעיף 01.02.0085?';
 const actual=selectXlsxBoqLine(nativeRows,question,nativeText);
 assert.equal(actual.total,441000);
 assert.deepEqual([actual.quantityCell,actual.priceCell,actual.totalCell],['D9','E9','F9']);
 assert.equal(actual.quote,nativeText.slice(actual.start,actual.end));
 assert.equal(actual.vatBasis,null);
 assert.match(renderXlsxBoqLine(actual,'S2'),/2,100.*D9.*210\.00.*E9.*441,000\.00/u);
 assert.equal(selectXlsxBoqLine(nativeRows,question,nativeText.replace('2100','2500')),null);
 assert.equal(selectXlsxBoqLine(nativeRows,'מה מחיר 01.02.0085 וגם 01.02.0086?',nativeText),null);
 assert.equal(selectXlsxBoqLine(nativeRows,question,nativeText+'\n'+actual.quote),null);
 const changed=structuredClone(nativeRows);
 changed[1].cells.at(-1).value='=D9*D9';
 assert.equal(selectXlsxBoqLine(changed,question,nativeText),null);
});

test('unrelated comments, image parts and hyperlinks leave other rows available',async()=>{
 const bytes=workbook([{name:'Prices',rows:[]}],{
  'xl/worksheets/sheet1.xml':sheetXml([
   row(1,[['A1','Annotated']]),row(2,[['A2','Linked']]),row(3,[['A3','Verified price']]),
  ],'<hyperlinks><hyperlink ref="A2:B2" r:id="link"/></hyperlinks><legacyDrawing r:id="vml"/>'),
  'xl/worksheets/_rels/sheet1.xml.rels':rels([['notes','comments','../comments1.xml'],['link','hyperlink','https://example.invalid',true]]),
  'xl/comments1.xml':`<comments xmlns="${ns}"><authors><author>A</author></authors><commentList><comment ref="C1" authorId="0"><text><t>Unverified note</t></text></comment></commentList></comments>`,
  'xl/media/unbound.png':Buffer.from('Unverified image'),
 });
 const result=await buildXlsxSourceManifest(bytes);
 assert.equal(result.nativeVerification.complete,false);
 assert.deepEqual(result.nativeVerification.rows,[{sheet:'Prices',row:3,cells:[{address:'A3',value:'Verified price',kind:'text'}]}]);
});

test('ambiguous cell placement does not produce evidence for its worksheet',async()=>{
 const bytes=workbook([{name:'Ambiguous',rows:[row(1,[['A1','first'],['A1','duplicate']]),row(2,[['A3','wrong row']])]},{name:'Clear',rows:[row(3,[['A3','verified']])]}]);
 const result=await extractXlsxSource(bytes);
 assert.deepEqual(result.nativeRows,[{sheet:'Clear',row:3,cells:[{address:'A3',value:'verified',kind:'text'}]}]);
});

test('a worksheet belongs to row evidence only through the package workbook relationship',async()=>{
 const bytes=workbook([{name:'Unbound worksheet',rows:[row(1,[['A1','Value from an orphaned workbook']])]}],{
  '_rels/.rels':rels([['rId1','officeDocument','xl/alternateWorkbook.xml']]),
 });
 const result=await extractXlsxSource(bytes);
 assert.deepEqual(result.nativeRows,[]);
});
