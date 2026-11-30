import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {prepareLettersDb,runLettersSql,jsonSql} from './letters-db.mjs';
const migration='supabase/migrations/20261031120000_project_correspondence.sql';
await prepareLettersDb();
runLettersSql("do $$ begin if not exists(select from pg_roles where rolname='service_role') then create role service_role; end if; end $$; create table if not exists public.profiles(id uuid primary key);");
if(fs.existsSync(migration)){
 runLettersSql('drop table if exists public.project_correspondence cascade; drop function if exists public.write_project_correspondence(jsonb); drop function if exists public.guard_project_correspondence_write();');
 runLettersSql(fs.readFileSync(migration,'utf8'));
}
const owner='10000000-0000-4000-8000-000000000001',project='90000000-0000-4000-8000-000000000001',draft='90000000-0000-4000-8000-000000000002';
const payload={operation:'save',projectId:project,clientDraftId:draft,expectedRevision:0,operationId:'90000000-0000-4000-8000-000000000003',subject:'בקשת הנחיה',recipient:'מנהל הפרויקט',content:'נא לקבל הנחיה כתובה.',sourceRefs:[]};
runLettersSql(`insert into public.projects(id,name,contractor_id) values('${project}','סינתטי בלבד','${owner}') on conflict do nothing;`);
const write=p=>jsonSql(`select public.write_project_correspondence('${JSON.stringify(p).replaceAll("'","''")}'::jsonb);`,{role:'authenticated',userId:owner});
test('ordinary letters save and reopen with no financial record; retry has one identity',()=>{
 runLettersSql(`delete from public.project_correspondence where project_id='${project}';`);
 const first=write(payload),retry=write(payload);
 assert.equal(first.id,retry.id);assert.equal(first.revision,1);assert.equal(first.status,'DRAFT');assert.equal(first.content,payload.content);
 assert.equal(jsonSql(`select count(*)::integer from public.project_correspondence where project_id='${project}';`),1);
 assert.equal(jsonSql(`select count(*)::integer from public.pricing_ledger where project_id='${project}';`),0);
 assert.equal(Object.hasOwn(first,'total_amount_excl_vat'),false);
});
test('editing saves the same ordinary letter and stale or changed retries cannot overwrite it',()=>{
 const change={...payload,expectedRevision:1,operationId:'90000000-0000-4000-8000-000000000004',content:'נא לקבל הנחיה כתובה לפני המשך העבודה.'};
 const result=write(change);assert.equal(result.revision,2);assert.equal(result.client_draft_id,draft);
 assert.throws(()=>write({...payload,operationId:'90000000-0000-4000-8000-000000000005'}),error=>error.code==='PT409');
 assert.throws(()=>write({...change,content:'different retry'}),error=>error.code==='PT409');
 assert.equal(jsonSql(`select to_jsonb(content) from public.project_correspondence where project_id='${project}';`),change.content);
});
test('another owner cannot read or edit the ordinary letter',()=>{
 assert.equal(jsonSql(`select count(*)::integer from public.project_correspondence where project_id='${project}';`,{role:'authenticated',userId:'10000000-0000-4000-8000-000000000002'}),0);
 assert.throws(()=>jsonSql(`select public.write_project_correspondence('${JSON.stringify({...payload,expectedRevision:2})}'::jsonb);`,{role:'authenticated',userId:'10000000-0000-4000-8000-000000000002'}),error=>error.code==='42501');
});
test('ordinary source quotations are verified against the current owned document and failures are atomic',()=>{
 const document='90000000-0000-4000-8000-000000000008',sourceDraft='90000000-0000-4000-8000-000000000009';
 runLettersSql(`insert into public.documents(id,project_id,title,extracted_text,ocr_status) values('${document}','${project}','הנחיה.txt','אין אישור ביצוע לפני הנחיה כתובה.','COMPLETED') on conflict(id) do update set extracted_text=excluded.extracted_text;`);
 const input={...payload,clientDraftId:sourceDraft,operationId:'90000000-0000-4000-8000-000000000010',sourceRefs:[{documentId:document,basis:'DOCUMENT',quote:'אושר תשלום ללא תנאים.'}]};
 assert.throws(()=>write(input),error=>error.code==='PT422');
 assert.equal(jsonSql(`select count(*)::integer from public.project_correspondence where client_draft_id='${sourceDraft}';`),0);
 const valid={...input,sourceRefs:[{documentId:document,basis:'DOCUMENT',quote:'אין אישור ביצוע לפני הנחיה כתובה.'}]};
 assert.equal(write(valid).source_refs[0].quote,valid.sourceRefs[0].quote);
 runLettersSql(`update public.documents set extracted_text='נדרש אישור חדש.' where id='${document}';`);
 assert.throws(()=>write({...valid,expectedRevision:1,operationId:'90000000-0000-4000-8000-000000000011'}),error=>error.code==='PT422');
 assert.equal(jsonSql(`select revision from public.project_correspondence where client_draft_id='${sourceDraft}';`),1);
});
test('marking sent is a separate explicit operation and prevents later edits',()=>{
 const p={operation:'markSent',projectId:project,clientDraftId:draft,expectedRevision:2,operationId:'90000000-0000-4000-8000-000000000006'};
 const result=write(p);assert.equal(result.status,'SENT');assert.equal(result.revision,3);assert.ok(result.sent_marked_at);
 assert.equal(write(p).revision,3);
 assert.throws(()=>write({...payload,expectedRevision:3,operationId:'90000000-0000-4000-8000-000000000007'}),error=>error.code==='PT409');
});
const fragmentMigration='supabase/migrations/20261130120000_verified_estimate_correspondence.sql';
const jobsMigration=fs.readFileSync('supabase/migrations/20261030100807_codex_runtime_jobs.sql','utf8');
runLettersSql(jobsMigration.slice(0,jobsMigration.indexOf('create table if not exists private.contractor_ai_lease')));
if(fs.existsSync(fragmentMigration)) runLettersSql(fs.readFileSync(fragmentMigration,'utf8'));

const fragmentDocument='90000000-0000-4000-8000-000000000020';
const fragmentDraft='90000000-0000-4000-8000-000000000021';
const generationJob='90000000-0000-4000-8000-000000000022';
const fragmentSource={documentId:fragmentDocument,title:'estimate.pdf',pageLabel:'1',quote:'150 | 37.60 | 5640.00',
 basis:'DOCUMENT',status:'VERIFIED',manualNote:null,sourceId:'S1',textHash:'b'.repeat(64),
 fragment:{sourceHash:'a'.repeat(64),unitId:'pdf:page:1',targetId:'fragment:table:0:row:1',imageHash:'c'.repeat(64),generationJobId:generationJob}};
const fragmentInput={...payload,clientDraftId:fragmentDraft,operationId:'90000000-0000-4000-8000-000000000023',sourceRefs:[fragmentSource]};
const jobResult=JSON.stringify({success:true,purpose:'correspondence',sourceRefs:[fragmentSource]});
runLettersSql(`
 insert into public.profiles(id) values('${owner}') on conflict do nothing;
 insert into public.documents(id,project_id,title,extracted_text,ocr_status,content_hash,extracted_text_hash)
 values('${fragmentDocument}','${project}','estimate.pdf','Partial PDF','REQUIRES_REVIEW','${fragmentSource.fragment.sourceHash}','${fragmentSource.textHash}')
 on conflict(id) do update set content_hash=excluded.content_hash,extracted_text_hash=excluded.extracted_text_hash;
 insert into public.project_ai_jobs(id,owner_id,project_id,kind,state,client_context_id,request_key,input_hash,payload,profile_snapshot,result)
 values('${generationJob}','${owner}','${project}','letter','SUCCEEDED','${fragmentDraft}','correspondence-test-fragment','${'d'.repeat(64)}','{}','{}','${jobResult}')
 on conflict(id) do update set state=excluded.state,client_context_id=excluded.client_context_id,result=excluded.result;
`);
test('ordinary correspondence saves the canonical confirmed row of a partial PDF',()=>{
 const saved=write(fragmentInput);
 assert.deepEqual(saved.source_refs,[fragmentSource]);
 assert.deepEqual(write(fragmentInput),saved);
});
test('fragment validation rejects a modified source, an unrelated draft and an unsuccessful job',()=>{
 const revision={...fragmentInput,expectedRevision:1,operationId:'90000000-0000-4000-8000-000000000024'};
 for(const patch of [{quote:'Unverified amount'},{pageLabel:'2'},{fragment:{...fragmentSource.fragment,imageHash:'e'.repeat(64)}}]){
  assert.throws(()=>write({...revision,sourceRefs:[{...fragmentSource,...patch}]}),error=>error.code==='PT422');
 }
 assert.throws(()=>write({...revision,expectedRevision:0,clientDraftId:'90000000-0000-4000-8000-000000000025'}),error=>error.code==='PT422');
 runLettersSql(`update public.project_ai_jobs set state='FAILED' where id='${generationJob}';`);
 try{assert.throws(()=>write(revision),error=>error.code==='PT422');}
 finally{runLettersSql(`update public.project_ai_jobs set state='SUCCEEDED' where id='${generationJob}';`);}
});
test('an authenticated caller cannot seed or borrow a protected fragment result',()=>{
 const rejected=error=>error.code==='PT422';
 const other='10000000-0000-4000-8000-000000000002';
 runLettersSql(`insert into public.profiles(id) values('${other}') on conflict do nothing;`);
 assert.throws(()=>runLettersSql(`update public.project_ai_jobs set result='{}' where id='${generationJob}';`,
  {role:'authenticated',userId:owner}),error=>error.code==='42501');
 runLettersSql(`update public.project_ai_jobs set owner_id='${other}' where id='${generationJob}';`);
 try{
  assert.throws(()=>write({...fragmentInput,expectedRevision:1,
   operationId:'90000000-0000-4000-8000-000000000028'}),rejected);
 }finally{runLettersSql(`update public.project_ai_jobs set owner_id='${owner}' where id='${generationJob}';`);}
});
test('editing accepts the same confirmed fragment until the saved file or transcript changes',()=>{
 const revision={...fragmentInput,expectedRevision:1,operationId:'90000000-0000-4000-8000-000000000026',content:'Edited content'};
 assert.equal(write(revision).revision,2);
 const next={...revision,expectedRevision:2,operationId:'90000000-0000-4000-8000-000000000027'};
 for(const [field,original] of [['content_hash',fragmentSource.fragment.sourceHash],['extracted_text_hash',fragmentSource.textHash]]){
  runLettersSql(`update public.documents set ${field}='${'f'.repeat(64)}' where id='${fragmentDocument}';`);
  try{
   assert.throws(()=>write(next),error=>error.code==='PT422');
   assert.equal(write(revision).revision,2);
  }finally{runLettersSql(`update public.documents set ${field}='${original}' where id='${fragmentDocument}';`);}
 }
});
