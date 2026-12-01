import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import {registerHooks} from 'node:module';
import {digest,literal,sourceHash,sourceDocument,readingAssembly,readingUnit,unitResponse} from './codex-runtime/visual-reading-fixtures.mjs';
const load=async file=>import(file).catch(error=>{if(error.code==='ERR_MODULE_NOT_FOUND'&&error.url?.endsWith(file.slice(2)))return {};throw error;});
const history=await load('../src/utils/document-reading-history.ts');
const call=(name,...args)=>{assert.equal(typeof history[name],'function','Missing reading history contract: '+name);return history[name](...args);};
const oldText='המעבר יישאר פתוח. גרסה עם תווי גופן שגויים.';
const saved=()=>sourceDocument({extracted_text:oldText,extracted_text_hash:digest(oldText),ai_status:'VALIDATED',category:'EXECUTION',parsed_json:{owner_note:'keep',financial_data:{total_amount:123},summary:'manual',full_markdown:oldText}});

test('old_literal_quote_resolves_after_glyph_correction',()=>{
 const before=saved(),patch=call('createReadingPatch',before,readingAssembly(literal));
 const after={...before,...patch},old=call('resolveReadingVersion',after,{textHash:digest(oldText),quote:oldText});
 assert.equal(old.text,oldText);assert.equal(old.sourceHash,sourceHash);
 assert.equal(after.extracted_text,literal);assert.equal(after.ai_status,'VALIDATED');assert.equal(after.category,'EXECUTION');
 assert.equal(after.parsed_json.owner_note,'keep');assert.deepEqual(after.parsed_json.financial_data,{total_amount:123});assert.equal(after.parsed_json.summary,'manual');
 assert.equal(after.parsed_json.analysis_stale,true);assert.equal(Object.hasOwn(patch,'ai_status'),false);
 assert.equal(Object.hasOwn(after.parsed_json.source_reading_history[0],'source_reading_history'),false);
});
test('first_hash_of_an_existing_stored_file_keeps_its_previous_literal_reading_available',()=>{
 const before={...saved(),content_hash:null},patch=call('createReadingPatch',before,readingAssembly(literal));
 const after={...before,...patch,content_hash:sourceHash};
 const previous=call('resolveReadingVersion',after,{textHash:digest(oldText),quote:oldText});
 assert.equal(previous?.text,oldText,'Adding the verified file hash must not hide its previous transcript');
 assert.equal(previous.sourceHash,sourceHash);assert.equal(after.parsed_json.owner_note,'keep');
 assert.deepEqual(after.parsed_json.financial_data,{total_amount:123});
});
test('a_missing_row_hash_cannot_rebind_a_previous_reading_from_different_verified_bytes',()=>{
 const before={...saved(),content_hash:null};
 before.parsed_json.source_reading={version:'docx-image-coverage-v1',sourceHash:'9'.repeat(64),complete:false};
 assert.throws(()=>call('createReadingPatch',before,readingAssembly(literal)),/source/i);
});
test('model_description_is_not_literal_quote',()=>{
 const doc=sourceDocument({extracted_text:'',extracted_text_hash:digest(''),parsed_json:{source_reading:readingAssembly('').verification,source_reading_visual_descriptions:[{unitId:'pdf:1',location:{page:1},text:'The drawing shows an access route.'}]}});
 assert.equal(call('resolveReadingVersion',doc,{quote:'The drawing shows an access route.'}),null);
});
test('catalog_omits_history_and_raw_unit_transcripts',()=>{
 const before=saved(),after={...before,...call('createReadingPatch',before,readingAssembly())};
 after.parsed_json.source_reading_units=[{text:'raw full transcript'}];after.parsed_json.raw_response='raw model response';
 const catalog=call('projectDocumentForCatalog',after);
 for(const key of ['source_reading_history','source_reading_units','raw_response'])assert.equal(Object.hasOwn(catalog.parsed_json,key),false);
 assert.equal(catalog.extracted_text,literal);assert.equal(after.parsed_json.source_reading_units[0].text,'raw full transcript');
});
test('foreign_reading_version_is_denied',()=>{
 const doc=sourceDocument();doc.parsed_json.source_reading_history=[{sourceHash:'9'.repeat(64),textHash:digest(oldText),text:oldText,reading:null}];
 assert.equal(call('resolveReadingVersion',doc,{textHash:digest(oldText)}),null);
 assert.throws(()=>call('createReadingPatch',doc,readingAssembly(literal,{verification:{...readingAssembly().verification,sourceHash:'9'.repeat(64)}})));
});
test('identical_reading_does_not_append_history',()=>{
 const doc=sourceDocument(),patch=call('createReadingPatch',doc,readingAssembly(literal));
 assert.equal(patch.parsed_json.source_reading_history.length,0);
 const again=call('createReadingPatch',{...doc,...patch},readingAssembly(literal));assert.equal(again.parsed_json.source_reading_history.length,0);
});

test('changed_image_attempts_keep_raw_history_within_the_existing_read_only_commit_contract',async()=>{
 const sql=await fs.readFile('supabase/migrations/20261101085114_document_reading_jobs.sql','utf8');
 const allowed=[...sql.match(/\(previous_json-array\[([^\]]*)\]/)[1].matchAll(/'([^']+)'/g)].map(match=>match[1]);
 const oldUnits=[{unitId:'docx:logo',text:'old uncertain lettering',complete:false,views:[]}],before=saved();before.parsed_json.source_reading_units=oldUnits;const untouched=structuredClone(before);
 const strip=parsed=>Object.fromEntries(Object.entries(parsed).filter(([key])=>!allowed.includes(key)));
 for(const text of [oldText,literal]){
  const reading=readingAssembly(text),patch=call('createReadingPatch',before,reading),after={...before,...patch};
  assert.deepEqual(strip(patch.parsed_json),strip(before.parsed_json),'The read-only database commit must accept all changed metadata');
  assert.deepEqual(patch.parsed_json.source_reading_history.find(version=>version.units)?.units,oldUnits);
  assert.equal(call('resolveReadingVersion',after,{textHash:digest(oldText)}).text,oldText);
  assert.deepEqual(call('projectDocumentForCatalog',after).parsed_json.source_reading_history,undefined);
  assert.deepEqual(call('createReadingPatch',after,reading).parsed_json.source_reading_history,patch.parsed_json.source_reading_history,'An unchanged repeat must not duplicate an image attempt');
 }
 assert.deepEqual(before,untouched,'Adding history must not mutate the previous saved document');
});
test('complete_long_text_is_saved_without_summarizing_the_original',()=>{
 const full='Exact original paragraph.\n'.repeat(9000)+'END OF SOURCE';
 assert.equal(call('createReadingPatch',saved(),readingAssembly(full)).extracted_text,full);
});
test('an_incomplete_attempt_preserves_the_previous_good_text',()=>{
 const before=saved(),reading=readingAssembly('Partial new line');reading.verification.complete=false;reading.verification.issues=['Unclear digit'];
 const patch=call('createReadingPatch',before,reading);
 assert.equal(patch.extracted_text,oldText);assert.equal(patch.ocr_status,'REQUIRES_REVIEW');assert.equal(patch.parsed_json.source_reading.complete,false);
});

test('a_partial_Word_reading_retains_its_new_full_assembly_without_promoting_it_to_complete',()=>{
 const before=saved(),text='Newly assembled source photograph text.\n'.repeat(9000)+'LAST SOURCE IMAGE',reading=readingAssembly(text);
 Object.assign(reading.verification,{format:'DOCX',complete:false,nativeComplete:false,issues:['word/document.xml:UNSUPPORTED_PICT']});
 const patch=call('createReadingPatch',before,reading),after={...before,...patch},version=call('resolveReadingVersion',after,{textHash:digest(text)});
 assert.equal(after.extracted_text,oldText);assert.equal(after.ocr_status,'REQUIRES_REVIEW');assert.equal(after.parsed_json.source_reading.complete,false);
 assert.equal(version?.text,text,'A partial Word pass must not discard the newly assembled source text');assert.equal(version.reading.complete,false);
 assert.equal(call('createReadingPatch',after,reading).parsed_json.source_reading_history.length,1);
});
test('partial Excel image reading keeps the complete new grid as a separate version without replacing the old text',()=>{
 const before=saved(),grid='# Sheet: Quantities\n'+('Gate\t\t25\n'.repeat(30000))+'LAST_CELL_VALUE',reading=readingAssembly(grid);reading.verification.format='XLSX';reading.verification.complete=false;reading.verification.issues=['Missing embedded image'];
 const patch=call('createReadingPatch',before,reading),after={...before,...patch};assert.equal(after.extracted_text,oldText);assert.equal(after.ocr_status,'REQUIRES_REVIEW');
 const attempt=call('resolveReadingVersion',after,{textHash:digest(grid)});assert.equal(attempt?.text,grid,'A partial picture must not discard the complete native cell grid');assert.equal(attempt.reading.complete,false);
 const repeated=call('createReadingPatch',after,reading);assert.equal(repeated.parsed_json.source_reading_history.length,1);assert.equal(repeated.parsed_json.owner_note,'keep');
});
test('assembly_retains_native_order_and_excludes_descriptions_from_quotable_text',()=>{
 const unit=readingUnit(),reply=unitResponse(unit),manifest={sourceHash,manifestHash:'2'.repeat(64),format:'DOCX',nativeText:'Before\nAfter',nativeVerification:null,units:[unit],issues:[],assembly:[{kind:'native',text:'Before\n'},{kind:'unit',unitId:unit.id},{kind:'native',text:'\nAfter'}]};
 const verified={unitId:unit.id,inputHash:'3'.repeat(64),textHash:digest(literal),text:literal,tables:[],visualDescription:'A source diagram.',uncertainties:[],complete:true,
  views:[{viewId:unit.views[0].id,imageHash:unit.views[0].sha256,textHash:digest(literal),method:'native-match',confirmationHash:digest(literal),reading:reply,confirmation:reply}]};
 const result=call('assembleDocumentReading',manifest,[verified]);
 assert.equal(result.text,'Before\n'+literal+'\nAfter');assert.equal(result.text.includes('A source diagram.'),false);assert.equal(result.visualDescriptions[0].text,'A source diagram.');
 assert.equal(call('assembleDocumentReading',manifest,[]).verification.complete,false);
});

const hook=registerHooks({resolve(s,c,n){if(s==='@/utils/supabase/server')return {url:'data:text/javascript,export const createClient=async()=>globalThis.__readingHistoryDb;',shortCircuit:true};return n(s,c);}});
const route=await load('../src/app/api/documents/reading/route.ts');hook.deregister();
function database(doc=sourceDocument(),signedIn=true){
 return {auth:{getUser:async()=>({data:{user:signedIn?{id:'owner'}:null},error:null})},from(table){const filters={};const q={select(){return q;},eq(k,v){filters[k]=v;return q;},async maybeSingle(){return {data:table==='projects'?{id:filters.id}:doc.id===filters.id?structuredClone(doc):null,error:null};}};return q;}};
}
function request(extra={}){return new Request('http://localhost/api/documents/reading',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({projectId:sourceDocument().project_id,documentId:sourceDocument().id,...extra})});}
test('reading_detail_endpoint_checks_owner_project_and_unknown_parameters',async()=>{
 assert.equal(typeof route.POST,'function','Missing protected source-reading route');
 globalThis.__readingHistoryDb=database();assert.equal((await route.POST(request({model:'forged'}))).status,400);
 globalThis.__readingHistoryDb=database(sourceDocument(),false);assert.equal((await route.POST(request())).status,401);
 globalThis.__readingHistoryDb=database(sourceDocument({project_id:'dddddddd-dddd-4ddd-8ddd-dddddddddddd'}));assert.equal((await route.POST(request())).status,403);
 globalThis.__readingHistoryDb=database();const response=await route.POST(request()),detail=await response.json();
 assert.equal(response.status,200);assert.equal(detail.text,literal);assert.equal(detail.textHash,digest(literal));assert.equal(detail.current,true);
 assert.equal((await route.POST(request({textHash:'9'.repeat(64)}))).status,404);
});
test('the source browser opens the latest partial MSG without changing declared or cited versions',async()=>{
 const before={...saved(),title:'Survey.msg'},text='Native block ELEV 14.271',attempt=readingAssembly(text),prior=readingAssembly(oldText);
 const body={id:'8'.repeat(64),kind:'MESSAGE',name:'message.msg',parentId:null,payloadHash:sourceHash,textRanges:[{start:0,end:oldText.length}],unitIds:[],status:'READ'};
 Object.assign(prior.verification,{format:'MSG',msg:{sourceHash,parts:[body]}});
 before.parsed_json.source_reading=prior.verification;
 Object.assign(attempt.verification,{format:'MSG',complete:false,nativeComplete:false,msg:{sourceHash,parts:[]}});
 const after={...before,...call('createReadingPatch',before,attempt)};
 globalThis.__readingHistoryDb=database(after);
 const response=await route.POST(request({preferLatestAttempt:true})),latest=await response.json();
 assert.equal(response.status,200);
 assert.equal(latest.text,text);
 assert.equal(latest.current,false);
 assert.equal(latest.ready,false);
 assert.equal(latest.latestAttemptTextHash,digest(text));
 assert.equal((await (await route.POST(request())).json()).text,oldText);
 assert.equal((await (await route.POST(request({textHash:digest(oldText),quote:oldText}))).json()).text,oldText);
 assert.equal((await route.POST(request({preferLatestAttempt:true,quote:oldText}))).status,400);
 const legacy=structuredClone(after);
 delete legacy.parsed_json.source_reading.latestAttemptTextHash;
 globalThis.__readingHistoryDb=database(legacy);
 assert.equal((await (await route.POST(request({preferLatestAttempt:true}))).json()).text,text);
 const changed=structuredClone(after);
 for(const version of changed.parsed_json.source_reading_history)if(version.textHash===digest(text))version.sourceHash='9'.repeat(64);
 globalThis.__readingHistoryDb=database(changed);
 assert.equal((await (await route.POST(request({preferLatestAttempt:true}))).json()).text,oldText);
});
test('full_verification_transcripts_are_available_when_the_source_is_opened',async()=>{
 const doc=sourceDocument();doc.parsed_json.source_reading_units=[{unitId:'pdf:1',views:[{reading:{text:'Quantity 12'},confirmation:{text:'Quantity 12'}}]}];
 globalThis.__readingHistoryDb=database(doc);
 const response=await route.POST(request()),detail=await response.json();assert.equal(response.status,200);
 assert.deepEqual(detail.reading.units,doc.parsed_json.source_reading_units);
});
test('a_quote_matching_two_different_readings_requires_a_version',()=>{
 const doc=sourceDocument();doc.parsed_json.source_reading_history=[{sourceHash,textHash:digest(literal+' Older footer'),text:literal+' Older footer',reading:null}];
 assert.equal(call('resolveReadingVersion',doc,{quote:literal}),null);
 assert.equal(call('resolveReadingVersion',doc,{quote:literal,textHash:digest(literal)}).text,literal);
});

const partialPdf = () => {
 const document=sourceDocument({storage_path:'owner/project/synthetic.pdf',ocr_status:'REQUIRES_REVIEW'});
 const reading=document.parsed_json.source_reading;
 reading.complete=false;
 reading.expectedUnits[0].status='REQUIRES_REVIEW';
 return {document,reading};
};
test('locates physical PDF pages requiring review without exposing their contents',()=>{
 const {document,reading}=partialPdf();
 reading.expectedUnits.push({...reading.expectedUnits[0],id:'pdf:2',locations:[{page:2}],status:'READ'});
 assert.deepEqual(call('getPdfReadingReviewPages',document),[1]);
});
test('review addresses require a matching saved file and current server reading',()=>{
 for(const invalidate of [
  document=>{document.storage_path=null;},
  document=>{document.content_hash=null;},
  document=>{document.content_hash='9'.repeat(64);},
  document=>{document.extracted_text_hash='9'.repeat(64);},
  (_document,reading)=>{reading.manifestHash='invalid';},
  (_document,reading)=>{reading.createdBy.profileRevision=0;},
  (_document,reading)=>{reading.format='MSG';},
 ]){
  const {document,reading}=partialPdf();
  invalidate(document,reading);
  assert.deepEqual(call('getPdfReadingReviewPages',document),[]);
 }
});
test('an ambiguous PDF page number is excluded',()=>{
 const {document,reading}=partialPdf();
 reading.expectedUnits.push({...reading.expectedUnits[0],status:'READ'});
 assert.deepEqual(call('getPdfReadingReviewPages',document),[]);
});
