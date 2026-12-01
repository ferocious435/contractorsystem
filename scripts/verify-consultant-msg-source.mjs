import assert from 'node:assert/strict';
import test from 'node:test';
import {digest,readingAssembly,sourceDocument} from './codex-runtime/visual-reading-fixtures.mjs';
import {createReadingPatch,resolveMsgReadingPart,latestReadingAttempt} from '../src/utils/document-reading-history.ts';
import {loadNamedPartialMsgSource} from '../src/utils/consultant-msg-source.server.ts';

const msg=Buffer.from('synthetic named Outlook source'),dwg=Buffer.from('synthetic source draw data');
const sourceHash=digest(msg),drawingHash=digest(dwg),rootId='1'.repeat(64),drawingId='2'.repeat(64);
const otherDwg=Buffer.from('second synthetic drawing'),otherId='3'.repeat(64),otherHash=digest(otherDwg);
const title='RE Drainage Road 14 - East site survey.msg';
const body='The channel is above the concrete outlet. The measuring points were not identified in the email.';
const question='What does RE Drainage Road 14 say about the concrete outlet? Give the elevation for point P6 and point P1.';
const attributes=[
 {handle:'2AC',layer:'Survey',block:'Point',position:[120,315,14.271],tag:'NAME',value:'P6'},
 {handle:'2AC',layer:'Survey',block:'Point',position:[120,315,14.271],tag:'ELEV',value:'14.271'},
 {handle:'2AD',layer:'Survey',block:'Point',position:[117,309,13.616],tag:'NAME',value:'P1'},
 {handle:'2AD',layer:'Survey',block:'Point',position:[117,309,13.616],tag:'ELEV',value:'13.616'},
];
const label='CAD Model block attributes (drawing units, sheet coverage partial)';
const scope={ownerId:'owner',projectId:sourceDocument().project_id};
function fixture(savedAttributes=attributes,oldText='Previous source',extra){
 const doc=sourceDocument({title,content_hash:sourceHash,extracted_text:oldText,extracted_text_hash:digest(oldText),parsed_json:{}});
 const drawing=label+'\n'+savedAttributes.map(item=>JSON.stringify(item)).join('\n'),initial=body+'\n\n'+drawing;
 const text=extra?initial+'\n\n'+label+'\n'+extra.map(item=>JSON.stringify(item)).join('\n'):initial;
 const assembled=readingAssembly(text);
 const parts=[
  {id:rootId,kind:'MESSAGE',name:'message.msg',parentId:null,payloadHash:sourceHash,textRanges:[{start:0,end:body.length}],unitIds:[],status:'REQUIRES_REVIEW'},
  {id:drawingId,kind:'FILE',name:'survey.dwg',parentId:rootId,payloadHash:drawingHash,textRanges:[{start:body.length+2,end:initial.length}],unitIds:[],status:'REQUIRES_REVIEW'},
 ];
 if(extra)parts.push({id:otherId,kind:'FILE',name:'alternative.dwg',parentId:rootId,payloadHash:otherHash,textRanges:[{start:initial.length+2,end:text.length}],unitIds:[],status:'REQUIRES_REVIEW'});
 Object.assign(assembled.verification,{sourceHash,format:'MSG',complete:false,nativeComplete:false,msg:{sourceHash,parts,scope:{...scope,documentId:doc.id,sourceHash}}});
 return {...doc,...createReadingPatch(doc,assembled)};
}
function dependencies(overrides={}){
 return {
  async download(){return msg;},
  async extract(file){assert.deepEqual(file,msg);return {sourceHash,rootPartId:rootId,
   parts:[{id:rootId,name:'message.msg',issues:[],body:{complete:true,text:body}},
    {id:drawingId,name:'survey.dwg',payloadHash:drawingHash}],payloads:new Map([[drawingId,dwg]])};},
  async render(file){assert.deepEqual(file,dwg);return {sourceHash:drawingHash,modelAttributes:attributes};},
  ...overrides,
 };
}
test('a unique named partial email exposes only independently confirmed body and requested CAD entries',async()=>{
 const document=fixture(),result=await loadNamedPartialMsgSource({},[document],scope,question,dependencies());
 assert.equal(result.sources.length,3);
 assert.match(result.sources[0].quote,/channel is above/);
 assert.equal(result.sources[0].msgPart,undefined);
 assert.equal(result.sources[1].msgPart.partId,drawingId);
 assert.equal(result.sources[2].msgPart.sourceHash,sourceHash);
 assert.match(result.sources.map(s=>s.quote).join('\n'),/14\.271[\s\S]*13\.616/u);
 assert.equal(document.ocr_status,'REQUIRES_REVIEW');
 assert.ok(result.gaps.length);
 const version=latestReadingAttempt(document);
 for(const source of result.sources)assert.ok(resolveMsgReadingPart(version,{partId:source.msgPart?.partId??rootId,quote:source.quote}));
});
test('cross-project scope, unknown names and altered source bytes do not release cited values',async()=>{
 const document=fixture(),wrong={...scope,ownerId:'another owner'};
 assert.equal(await loadNamedPartialMsgSource({},[document],wrong,question,dependencies()),null);
 assert.equal(await loadNamedPartialMsgSource({},[document],scope,'What is the elevation of point P6?',dependencies()),null);
 assert.equal(await loadNamedPartialMsgSource({},[document,{...document,id:'ambiguous'}],scope,question,dependencies()),null);
 const mismatch=await loadNamedPartialMsgSource({},[document],scope,question,dependencies({async download(){return Buffer.from('changed');}}));
 assert.deepEqual(mismatch.sources,[]);
 const tamper=fixture(attributes.map(item=>item.tag==='ELEV'?{...item,value:'99.000'}:item));
 const result=await loadNamedPartialMsgSource({},[tamper],scope,question,dependencies());
 assert.deepEqual(result.sources.map(s=>s.quote),[body]);
});
test('the first incomplete reading supports the same exact citations even without a previous version',async()=>{
 const document=fixture(attributes,'');
 assert.equal(latestReadingAttempt(document),null);
 const result=await loadNamedPartialMsgSource({},[document],scope,question,dependencies());
 assert.equal(result.sources.length,3);
 assert.equal(result.sources[0].textHash,document.extracted_text_hash);
 assert.ok(result.sources.some(source=>source.msgPart?.partId===drawingId));
});
test('a point named by two attachments remains ambiguous while a unique point stays available',async()=>{
 const conflicting=attributes.slice(0,2).map(item=>item.tag==='ELEV'?{...item,value:'99.000'}:item);
 const document=fixture(attributes,'Previous source',conflicting);
 const base=dependencies();
 const available=dependencies({async extract(file){
  const result=await base.extract(file);
  result.parts.push({id:otherId,name:'alternative.dwg',payloadHash:otherHash});
  result.payloads.set(otherId,otherDwg);
  return result;
 }});
 const result=await loadNamedPartialMsgSource({},[document],scope,question,available);
 assert.equal(result.sources.length,2);
 assert.match(result.sources[1].quote,/13\.616/u);
 assert.ok(result.sources.every(source=>!source.quote.includes('14.271')&&!source.quote.includes('99.000')));
 assert.ok(result.gaps.some(gap=>gap.reason.includes('p6')));
 const scoped=await loadNamedPartialMsgSource({},[document],scope,question+' Use survey.dwg.',available);
 assert.equal(scoped.sources.length,3);
 assert.ok(scoped.sources.some(source=>source.quote.includes('14.271')));
});
