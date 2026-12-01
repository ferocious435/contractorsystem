import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createVisualReadingCache,retainedReadingUnit} from '../src/server/ai/visual-reading-cache.server.ts';
import {retainFragmentProgress} from '../src/server/ai/visual-source-reader.server.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import {readingUnit,unitResponse,digest} from './codex-runtime/visual-reading-fixtures.mjs';
import sharp from 'sharp';
import {enlargePrintedRow,renderPrintedRows} from '../src/server/ai/visual-printed-rows.server.ts';
import {readingUnitInputHash,unitReadingLiteral} from '../src/server/ai/visual-reading-cache.server.ts';
const load=async file=>import(file).catch(error=>{if(error.code==='ERR_MODULE_NOT_FOUND'&&error.url?.endsWith(file.slice(2)))return {};throw error;});
const contracts=await load('../src/utils/visual-fragment-contracts.ts'),proofs=await load('../src/server/ai/visual-fragment-proof.server.ts');
const call=(api,name,...args)=>{assert.equal(typeof api[name],'function','Missing addressed-fragment contract: '+name);return api[name](...args);};
const scope={ownerId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',projectId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',documentId:'cccccccc-cccc-4ccc-8ccc-cccccccccccc',sourceHash:'1'.repeat(64)};
const canonical=value=>JSON.stringify((function sort(v){return Array.isArray(v)?v.map(sort):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(key=>[key,sort(v[key])])):v;})(value));
function fixture(first='כ570',second='570'){
 const unit=readingUnit({localText:''}),rows=[['סוג','כמות','יחידה','הערה'],['הכנה','10','יום',''],['חפירה','20','מטר',''],['מקטע',first,'מטר',''],['כיסוי','30','מטר',''],['סיום','40','יום','']];
 const a=unitResponse(unit,{text:'הוראות ביצוע',tables:[rows]}),b=structuredClone(a);b.tables[0][3][1]=second;
 const view=unit.views[0],image={sha256:view.sha256,width:view.width,height:view.height,rect:view.rect};
 const base={unitId:unit.id,inputHash:readingUnitInputHash(unit),text:unitReadingLiteral(a),textHash:digest(unitReadingLiteral(a)),tables:structuredClone(a.tables),visualDescription:'',uncertainties:['Numeric or source verification failed: '+view.id],complete:false,
  views:[{viewId:view.id,imageHash:view.sha256,textHash:digest(unitReadingLiteral(a)),confirmationHash:digest(unitReadingLiteral(b)),method:'visual-double-pass',reading:a,confirmation:b,readingImage:image,confirmationImage:image}],createdBy:{jobId:'dddddddd-dddd-4ddd-8ddd-dddddddddddd',rulesVersion:'visual-reading-rules-v2',profileRevision:1}};
 return {unit,base};
}
function exampleProof(unit,base,target,value=['מקטע','כ570','מטר','']){
 const bytes=Buffer.from('original enlarged row with its physical context'),rect={x:0,y:0.2,width:1,height:0.5},image={id:'fragment:test',sha256:digest(bytes),width:600,height:300,rect,bytes};
 const blocks=[{id:target.anchors[0].id,value:target.anchors[0].value},{id:target.id,value},{id:target.anchors[1].id,value:target.anchors[1].value}];
 const response={targetId:target.id,blocks,uncertainties:[]},raw=JSON.stringify(response);
 return {image,proof:{version:'visual-fragment-proof-v1',scope,unitId:unit.id,inputHash:base.inputHash,baseEvidenceHash:digest(canonical(base.views)),target,rect,image:{...image,bytes:undefined},raw:[raw,raw],readings:[response,structuredClone(response)],value,createdBy:{jobId:'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',profileRevision:1}}};
}

// Break caught: a numeric comparison that drops row labels, approximation, negation or range direction.
test('localized_row_keeps_approximation_and_labels',()=>{
 for(const [a,b] of [['כ570','570'],['לא מאושר','מאושר'],['10.07.2026','12.07.2026'],['W74–W116','W116–W74'],['מטר','מ״ר']]){
  const {unit,base}=fixture(a,b),plan=call(contracts,'planFragmentTargets',unit,base);
  assert.deepEqual(plan.targets.map(t=>t.address),[{kind:'table-row',table:0,row:3}]);assert.deepEqual(plan.issues,[]);
 }
});
test('duplicate_anchor_stays_partial',()=>{
 const {unit,base}=fixture();for(const p of [base.views[0].reading,base.views[0].confirmation])for(const row of [1,2,4,5])p.tables[0][row]=['זהה','10','מטר',''];
 const plan=call(contracts,'planFragmentTargets',unit,base);assert.equal(plan.targets.length,0);assert.ok(plan.issues.length);
});
test('matching_context_in_another_table_cannot_confirm_the_requested_table',()=>{
 const {unit,base}=fixture();
 for(const r of [base.views[0].reading,base.views[0].confirmation])r.tables.push(structuredClone(base.views[0].reading.tables[0]));
 const plan=call(contracts,'planFragmentTargets',unit,base);assert.equal(plan.targets.length,0);assert.ok(plan.issues.length);
});
test('shape_changes_and_unbound_uncertainties_stay_partial',()=>{
 for(const mutate of [b=>b.views[0].confirmation.tables[0][3].pop(),b=>b.views[0].confirmation.tables[0].splice(2,1),b=>b.views[0].reading.uncertainties.push('An unidentified diagram annotation is unclear')]){
  const {unit,base}=fixture();mutate(base);const plan=call(contracts,'planFragmentTargets',unit,base);assert.ok(plan.issues.length);
 }
});
test('literal_composition_keeps_raw_base',()=>{
 const {unit,base}=fixture(),target=call(contracts,'planFragmentTargets',unit,base).targets[0],{image,proof}=exampleProof(unit,base,target);
 assert.ok(call(proofs,'verifyFragmentProof',proof,scope,unit,base,target,image));
 const original=structuredClone(base),result=call(proofs,'composeFragmentReading',unit,base,[proof],scope);
 assert.equal(result.complete,true);assert.deepEqual(result.views,base.views);assert.deepEqual(base,original);
 assert.deepEqual(result.tables[0][3],['מקטע','כ570','מטר','']);assert.deepEqual(result.tables[0][2],['חפירה','20','מטר','']);
 assert.equal(result.composition.version,'visual-fragment-assembly-v1');assert.equal(result.composition.pending.length,0);assert.equal(result.textHash,digest(result.text));
 assert.equal(call(proofs,'composeFragmentReading',unit,base,[],scope).complete,false);
});
test('independent readings of all printed rows repair a missed letter in a saved PDF paragraph',async()=>{
 const {unit,base}=fixture(),[view]=base.views;
 const old=['A documented clause for the agreed scope.','The contractor proft is included in 20%.','Its price reference and scope apply.'];
 const updated=[old[0],old[1].replace('proft','profit'),old[2]];
 view.reading.text=['Unique clause heading',old.join(' '),'Unique following section'].join('\n');
 view.confirmation.text=view.reading.text.replace('proft','profi');
 view.confirmation.tables=structuredClone(view.reading.tables);
 view.textHash=digest(unitReadingLiteral(view.reading));view.confirmationHash=digest(unitReadingLiteral(view.confirmation));
 base.text=unitReadingLiteral(view.reading);base.textHash=view.textHash;
 const [target]=contracts.planFragmentTargets(unit,base).targets;
 const {image,proof}=exampleProof(unit,base,target,old.join(' '));
 const pixels=Buffer.alloc(600*150,255);
 for(const [index,top] of [20,60,100].entries())for(let y=top;y<top+10;y++)pixels.fill(10,y*600+30,y*600+80+index*40);
 const bytes=await sharp(pixels,{raw:{width:600,height:150,channels:1}}).png().toBuffer();
 const focus={id:'focus:test',bytes,sha256:digest(bytes),width:600,height:150,rect:{x:0.1,y:0.25,width:0.7,height:0.2}};
 proof.focusImage={...focus,bytes:undefined};
 proof.value=updated.join(' ');
 const reading=lines=>JSON.stringify({lines,uncertainties:[]});
 const initiallyMissed=[old[0],old[1].replace('proft','profi'),old[2]];
 const physicalRows=await renderPrintedRows(focus);
 assert.equal(physicalRows.length,3);
 const detail=await enlargePrintedRow(physicalRows[1],old[1]);
 assert.equal(detail.length,1);
 proof.printedRows={hashes:physicalRows.map(row=>row.sha256),raw:[reading(initiallyMissed),reading(updated)],
  recheck:{counts:[1],hashes:detail.map(part=>part.sha256),raw:[reading([updated[1]]),reading([updated[1]])]}};
 assert.ok(proofs.verifyFragmentProof(proof,scope,unit,base,target,image));
 const result=proofs.composeFragmentReading(unit,base,[proof],scope);
 assert.equal(result.complete,true);
 assert.ok(result.text.includes('contractor profit'));
 assert.deepEqual(result.views,base.views);
 assert.ok(proofs.retainedFragmentComposition(result,unit,scope));
 const render=async(_unit,rect)=>canonical(rect)===canonical(focus.rect)?focus:image;
 assert.equal(await proofs.verifyFragmentImages(result,unit,scope,render),true);
 const swapped=structuredClone(proof);
 swapped.printedRows.hashes.reverse();
 const wrongRows=proofs.composeFragmentReading(unit,base,[swapped],scope);
 assert.equal(await proofs.verifyFragmentImages(wrongRows,unit,scope,render),false);
 for(const rows of [updated.slice(1),[updated[0],updated[1].replace('20%','21%'),updated[2]]]){
  const bad=structuredClone(proof);bad.printedRows.raw=[reading(rows),reading(rows)];bad.value=rows.join(' ');
  assert.equal(proofs.verifyFragmentProof(bad,scope,unit,base,target,image),null);
 }
 const discord=structuredClone(proof);discord.printedRows.recheck.raw[1]=reading([old[1]]);
 assert.equal(proofs.verifyFragmentProof(discord,scope,unit,base,target,image),null);
 const newOmission=structuredClone(proof),badRow=updated[1].replace('contractor','contactor');
 newOmission.printedRows.recheck.raw=[reading([badRow]),reading([badRow])];
 newOmission.value=[updated[0],badRow,updated[2]].join(' ');
 assert.equal(proofs.verifyFragmentProof(newOmission,scope,unit,base,target,image),null);
 const absent=structuredClone(proof);delete absent.printedRows.recheck;
 assert.equal(proofs.verifyFragmentProof(absent,scope,unit,base,target,image),null);
});
test('a repaired paragraph retires old text notes only where each named observation was verified',()=>{
 const {unit,base}=fixture(),[view]=base.views;
 const text=['Unique opening heading','Station-nine','Time: 24 June 2025','Unique separate description',
  'For this work schedule costs applies.','Unique clause heading',
  '7.4 The clause reads costs first. The rate is 20% in this section. The schedule applies to the works.',
  'Unique end of section'];
 const notes=[
  'Во всплывающей подписи на аэрофотоснимке неразборчиво слово перед датой «24 June 2025»; обозначение «Station-nine» прочитано неуверенно.',
  'В абзаце перед выдержкой слово после «schedule» читается как «costs»; точное написание не вполне различимо.',
  'В мелком фрагменте пункта 7.4 неуверенно прочитаны формулировки «rate is 20%» и «schedule applies».',
  'В первой строке пункта 7.4 не вполне различимо, напечатано «costs» или «cost».',
 ];
 const unrelated='На схеме неясно, с какой стороны находится граница.';
 view.reading.text=text.join('\n');view.reading.uncertainties=[...notes,unrelated];
 view.confirmation.text=view.reading.text.replace('Time:','[unclear]:').replace('schedule costs','schedule cost').replace('costs first','cost first');
 view.confirmation.tables=structuredClone(view.reading.tables);
 view.textHash=digest(unitReadingLiteral(view.reading));view.confirmationHash=digest(unitReadingLiteral(view.confirmation));
 base.text=unitReadingLiteral(view.reading);base.textHash=view.textHash;
 const targets=contracts.planFragmentTargets(unit,base).targets;
 const fragments=targets.map(target=>exampleProof(unit,base,target,text[target.address.line]).proof);
 const clause=fragments.find(proof=>proof.target.address.line===6);
 const rows=['7.4 The clause reads costs first.','The rate is 20% in this section.','The schedule applies to the works.'];
 clause.focusImage={id:'focus:test',sha256:digest('focus'),width:600,height:150,rect:{x:0.1,y:0.25,width:0.7,height:0.2}};
 const raw=JSON.stringify({lines:rows,uncertainties:[]});
 clause.printedRows={hashes:rows.map(digest),raw:[raw,raw]};
 const result=proofs.composeFragmentReading(unit,base,fragments,scope);
 assert.deepEqual(result.uncertainties,['Unbound source uncertainty: '+unrelated]);
 assert.deepEqual(result.composition.resolvedSourceUncertainties,notes);
 assert.ok(proofs.retainedFragmentComposition(result,unit,scope));
 const withoutCaption=proofs.composeFragmentReading(unit,base,fragments.filter(p=>p.target.address.line!==2),scope);
 assert.ok(withoutCaption.uncertainties.includes('Unbound source uncertainty: '+notes[0]));
 const forged=structuredClone(result);
 forged.composition.resolvedSourceUncertainties.push(unrelated);
 assert.equal(proofs.retainedFragmentComposition(forged,unit,scope),null);
});
// Break caught: trusting a proof's result without binding its raw pair, original, address and scope.
test('fragment_proof_rejects_changed_binding',()=>{
 const {unit,base}=fixture(),target=call(contracts,'planFragmentTargets',unit,base).targets[0],{image,proof}=exampleProof(unit,base,target);
 const mutations=[p=>p.scope.ownerId='ffffffff-ffff-4fff-8fff-ffffffffffff',p=>p.scope.sourceHash='2'.repeat(64),p=>p.inputHash='2'.repeat(64),p=>p.baseEvidenceHash='2'.repeat(64),p=>p.target.address.row=2,p=>p.rect.y=0.3,p=>p.image.sha256='2'.repeat(64),p=>p.raw[1]='{}',p=>p.value[1]='999',p=>p.createdBy.profileRevision=0,p=>p.readings[1].uncertainties.push('unreadable')];
 for(const change of mutations){const bad=structuredClone(proof);change(bad);assert.equal(call(proofs,'verifyFragmentProof',bad,scope,unit,base,target,image),null);}
 const foreignImage={...image,bytes:Buffer.from('a different row')};assert.equal(call(proofs,'verifyFragmentProof',proof,scope,unit,base,target,foreignImage),null);
});
test('two_agreeing_reads_of_a_neighbor_row_do_not_confirm_the_target',()=>{
 const {unit,base}=fixture(),target=call(contracts,'planFragmentTargets',unit,base).targets[0],{image,proof}=exampleProof(unit,base,target);
 for(const response of proof.readings)response.blocks[0].value=['אחר','20','מטר',''];
 proof.raw=proof.readings.map(value=>JSON.stringify(value));assert.equal(call(proofs,'verifyFragmentProof',proof,scope,unit,base,target,image),null);
});
test('typography_is_accepted_without_rewriting_raw_and_empty_cells_are_preserved',()=>{
 const {unit,base}=fixture('ע״י','ע"י'),plan=call(contracts,'planFragmentTargets',unit,base);assert.deepEqual(plan.targets,[]);
 const result=call(proofs,'composeFragmentReading',unit,base,[],scope);assert.equal(result.complete,true);assert.deepEqual(result.views,base.views);assert.equal(result.tables[0][3][3],'');
});
test('json_object_key_order_does_not_invalidate_an_unchanged_proof',()=>{
 const {unit,base}=fixture(),target=call(contracts,'planFragmentTargets',unit,base).targets[0],{image,proof}=exampleProof(unit,base,target);
 const reordered=JSON.parse(canonical(base));assert.ok(call(proofs,'verifyFragmentProof',proof,scope,unit,reordered,target,image));
});
test('fragment_preserves_agreed_cells_and_column_positions',()=>{
 for(const value of [['מקטע','כ570','',''],['כ570','מקטע','מטר',''],['מקטע','כ570','סמ','']]){
  const {unit,base}=fixture(),target=call(contracts,'planFragmentTargets',unit,base).targets[0],{image,proof}=exampleProof(unit,base,target,value);
  assert.equal(call(proofs,'verifyFragmentProof',proof,scope,unit,base,target,image),null);
 }
});
test('a_fragment_cannot_drop_one_endpoint_of_a_disputed_range',()=>{
 const {unit,base}=fixture('W74–W116','W116–W74'),target=call(contracts,'planFragmentTargets',unit,base).targets[0],{image,proof}=exampleProof(unit,base,target,['מקטע','W74','מטר','']);
 assert.equal(call(proofs,'verifyFragmentProof',proof,scope,unit,base,target,image),null);
});
test('reflowed_page_locates_disputed_line_between_unique_anchors',()=>{
 const {unit,base}=fixture();const a=base.views[0].reading,b=base.views[0].confirmation;
 a.tables=[];b.tables=[];a.text='First unique heading\nContract amount 120 meters\nFinal unique approval';b.text='First unique\nheading\nContract amount 130 meters\nFinal unique approval';
 const plan=call(contracts,'planFragmentTargets',unit,base);assert.deepEqual(plan.targets.map(t=>t.address),[{kind:'line',line:1}]);
});
test('reflow_does_not_guess_between_duplicate_anchors_or_drop_insertions',()=>{
 const {unit,base}=fixture();const a=base.views[0].reading,b=base.views[0].confirmation;
 a.tables=[];b.tables=[];a.text='Repeated heading\nContract amount 120 meters\nRepeated heading';b.text='Repeated\nheading\nContract amount 130 meters\nRepeated heading\nextra obligation';
 const plan=call(contracts,'planFragmentTargets',unit,base);assert.equal(plan.targets.length,0);assert.ok(plan.issues.length);
});
test('reflowed_fragment_must_preserve_agreed_words_and_numbers',()=>{
 const {unit,base}=fixture();const a=base.views[0].reading,b=base.views[0].confirmation;a.tables=[];b.tables=[];
 a.text='First unique heading\nWork on road 7 is 120 meters\nFinal unique approval';b.text='First unique\nheading\nWork on road 7 is 130 meters\nFinal unique approval';
 const target=contracts.planFragmentTargets(unit,base).targets[0];assert.ok(target);
 assert.equal(proofs.preservesAgreedContent('Work on road 8 is 120 meters',base,target,unit),false);
 assert.equal(proofs.preservesAgreedContent('Work on road 7 is 120 meters',base,target,unit),true);
});
test('reflowed_disagreement_cannot_erase_agreed_words_when_lengths_differ',()=>{
 const {unit,base}=fixture();const a=base.views[0].reading,b=base.views[0].confirmation;a.tables=[];b.tables=[];
 a.text='First unique heading\nWork on road 7 totals 120 meters\nFinal unique approval';b.text='First unique\nheading\nWork on road 7 is totals 130 meters\nFinal unique approval';
 const target=contracts.planFragmentTargets(unit,base).targets[0];assert.ok(target);
 assert.equal(proofs.preservesAgreedContent('road 7 120 meters',base,target,unit),false);
});
test('reflowed_line_witness_is_bound_to_original_and_cannot_change_agreed_road',()=>{
 const {unit,base}=fixture();const a=base.views[0].reading,b=base.views[0].confirmation;a.tables=[];b.tables=[];
 a.text='First unique heading\nWork on road 7 is 120 meters\nFinal unique approval';b.text='First unique\nheading\nWork on road 7 is 130 meters\nFinal unique approval';
 base.text=unitReadingLiteral(a);base.textHash=digest(base.text);base.tables=[];base.views[0].textHash=digest(unitReadingLiteral(a));base.views[0].confirmationHash=digest(unitReadingLiteral(b));
 const target=contracts.planFragmentTargets(unit,base).targets[0],{image,proof}=exampleProof(unit,base,target,'Work on road 7 is 120 meters');
 assert.ok(proofs.verifyFragmentProof(proof,scope,unit,base,target,image));
 for(const r of proof.readings)r.blocks.find(v=>v.id===target.id).value='Work on road 8 is 120 meters';proof.value='Work on road 8 is 120 meters';proof.raw=proof.readings.map(JSON.stringify);
 assert.equal(proofs.verifyFragmentProof(proof,scope,unit,base,target,image),null);
});
test('reflow_with_extra_text_at_page_edge_stays_partial',()=>{
 const {unit,base}=fixture();const a=base.views[0].reading,b=base.views[0].confirmation;a.tables=[];b.tables=[];
 a.text='First unique heading\nContract amount 120 meters\nFinal unique approval';b.text='Unmatched extra obligation\nFirst unique\nheading\nContract amount 130 meters\nFinal unique approval';
 const plan=contracts.planFragmentTargets(unit,base);assert.ok(plan.issues.includes('Fragment text or table structure differs'));
});
function equalUncertainFixture(note='В слове «рельеф» буквы неразборчивы.'){
 const {unit,base}=fixture();const a=base.views[0].reading,b=base.views[0].confirmation;
 a.tables[0][3]=['Работы','По проекту рельеф 120 м','м',''];b.tables=structuredClone(a.tables);a.uncertainties=[note];b.uncertainties=[];
 base.text=unitReadingLiteral(a);base.textHash=digest(base.text);base.tables=structuredClone(a.tables);base.views[0].textHash=digest(unitReadingLiteral(a));base.views[0].confirmationHash=digest(unitReadingLiteral(b));return {unit,base};
}
test('short_unique_quote_in_agreed_row_requires_two_new_complete_blind_reads',()=>{
 const {unit,base}=equalUncertainFixture(),plan=contracts.planFragmentTargets(unit,base);assert.deepEqual(plan.targets.map(t=>t.address),[{kind:'table-row',table:0,row:3}]);
 assert.equal(proofs.composeFragmentReading(unit,base,[],scope).complete,false);
 const {image,proof}=exampleProof(unit,base,plan.targets[0],['Работы','По проекту рельеф 120 м','м','']);
 assert.ok(proofs.verifyFragmentProof(proof,scope,unit,base,plan.targets[0],image));
 assert.equal(proofs.composeFragmentReading(unit,base,[proof],scope).complete,true);
 const bad=structuredClone(proof);bad.raw[1]='{}';assert.equal(proofs.verifyFragmentProof(bad,scope,unit,base,plan.targets[0],image),null);
});
test('short_quote_remains_unbound_when_ambiguous_multiple_or_visual',()=>{
 for(const mode of ['repeat_cell','repeat_elsewhere','two_quotes','extra_issue','diagram','numeric_description']){
  const {unit,base}=equalUncertainFixture(),a=base.views[0].reading,b=base.views[0].confirmation;
  if(mode==='repeat_cell')a.tables[0][3][1]=b.tables[0][3][1]='рельеф и рельеф 120 м';
  if(mode==='repeat_elsewhere')a.tables[0][4][0]=b.tables[0][4][0]='рельеф';
  if(mode==='two_quotes')a.uncertainties=['Слова «рельеф» и «120» неясны.'];
  if(mode==='extra_issue')a.uncertainties=['Слово «рельеф» неясно, также неверен размер 120.'];
  if(mode==='diagram')a.uncertainties=['На схеме подпись «рельеф» расположена неясно.'];
  if(mode==='numeric_description'){a.visualDescription='схема 120';b.visualDescription='схема 130';}
  const plan=contracts.planFragmentTargets(unit,base);assert.ok(plan.issues.length,mode);
 }
});
test('diagram_or_description_occurrence_cannot_be_resolved_by_a_text_row',()=>{
 const {unit,base}=equalUncertainFixture('Надпись «рельеф» неразборчива.');for(const r of [base.views[0].reading,base.views[0].confirmation])r.visualDescription='схема с надписью рельеф';
 const p=contracts.planFragmentTargets(unit,base);assert.equal(p.targets.length,0);assert.ok(p.issues.some(x=>x.includes('Unbound source uncertainty')));
});
test('two_separate_problems_without_second_quote_remain_partial',()=>{
 const {unit,base}=equalUncertainFixture('Слово «рельеф» неразборчиво. Автор указан неясно.');const p=contracts.planFragmentTargets(unit,base);
 assert.equal(p.targets.length,0);assert.ok(p.issues.some(x=>x.includes('Unbound source uncertainty')));
});
test('short_numbers_in_diagram_do_not_become_text_evidence',()=>{
 const {unit,base}=equalUncertainFixture('Число «120» неразборчиво.');for(const r of [base.views[0].reading,base.views[0].confirmation])r.visualDescription='схема: отметка 120';
 const p=contracts.planFragmentTargets(unit,base);assert.equal(p.targets.length,0);assert.ok(p.issues.length);
});
test('unmapped_reflowed_duplicate_quote_cannot_bind',()=>{
 const {unit,base}=fixture();const a=base.views[0].reading,b=base.views[0].confirmation;a.tables=[];b.tables=[];
 a.text='First unique heading\nExpected рельеф construction\nFinal unique approval';b.text='First unique\nheading\nExpected рельеф construction\nFinal unique approval\nextra рельеф';a.uncertainties=['Слово «рельеф» неразборчиво.'];
 const p=contracts.planFragmentTargets(unit,base);assert.ok(p.issues.some(x=>x.includes('Unbound source uncertainty')));
});
test('previously_generated_unbound_note_is_not_a_second_unrelated_problem',()=>{
 const {unit,base}=equalUncertainFixture(),note=base.views[0].reading.uncertainties[0];base.uncertainties.push('Unbound source uncertainty: '+note);
 const p=contracts.planFragmentTargets(unit,base);assert.equal(p.targets.length,1);assert.ok(!p.issues.some(x=>x.includes('Unbound source uncertainty: Unbound source uncertainty:')));
});
test('one_unique_number_remains_pending_until_full_row_witnessed',()=>{
 const {unit,base}=equalUncertainFixture('Число «120» неразборчиво.');const p=contracts.planFragmentTargets(unit,base);
 assert.equal(p.targets.length,1);assert.equal(proofs.composeFragmentReading(unit,base,[],scope).complete,false);
 const {image,proof}=exampleProof(unit,base,p.targets[0],['Работы','По проекту рельеф 120 м','м','']);assert.ok(proofs.verifyFragmentProof(proof,scope,unit,base,p.targets[0],image));
 const bad=structuredClone(proof);for(const r of bad.readings)r.blocks.find(b=>b.id===p.targets[0].id).value=['Работы','По проекту рельеф 130 м','м',''];bad.value=['Работы','По проекту рельеф 130 м','м',''];bad.raw=bad.readings.map(JSON.stringify);assert.equal(proofs.verifyFragmentProof(bad,scope,unit,base,p.targets[0],image),null);
});
test('two_old_uncertain_reads_and_three_physical_witnesses_can_correct_only_quoted_word',()=>{
 const {unit,base}=equalUncertainFixture();base.views[0].confirmation.uncertainties=structuredClone(base.views[0].reading.uncertainties);
 const target=contracts.planFragmentTargets(unit,base).targets[0],value=['Работы','По проекту покрытие 120 м','м',''];
 const {image,proof}=exampleProof(unit,base,target,value),line={text:'По проекту покрытие 120 м',rect:{x:0.1,y:0.3,width:0.3,height:0.02},objectIndex:22,rotation:0};
 proof.correction={match:{line,choice:1,cell:1},image:{id:'line:1',sha256:digest('physical line pixels'),width:400,height:50,rect:line.rect},raw:JSON.stringify({text:line.text,uncertainties:[]})};
 assert.ok(proofs.verifyFragmentProof(proof,scope,unit,base,target,image));
 for(const mutate of [
  p=>delete p.correction,
  p=>p.correction.raw=JSON.stringify({text:'По проекту рельеф 120 м',uncertainties:[]}),
  p=>p.correction.match.line.rect.y=0.95,
  p=>{p.value[1]='По проекту покрытие 130 м';for(const r of p.readings)r.blocks.find(b=>b.id===target.id).value=p.value;p.raw=p.readings.map(JSON.stringify);},
 ]){const bad=structuredClone(proof);mutate(bad);assert.equal(proofs.verifyFragmentProof(bad,scope,unit,base,target,image),null);}
 const one=structuredClone(base);one.views[0].confirmation.uncertainties=[];assert.equal(proofs.verifyFragmentProof(proof,scope,unit,one,target,image),null);
});
test('correction_pixel_recheck_rejects_other_line_or_changed_source_crop',async()=>{
 const {unit,base}=equalUncertainFixture();base.views[0].confirmation.uncertainties=structuredClone(base.views[0].reading.uncertainties);
 const target=contracts.planFragmentTargets(unit,base).targets[0],value=['Работы','По проекту покрытие 120 м','м',''],{proof}=exampleProof(unit,base,target,value);
 const line={text:'По проекту покрытие 120 м',rect:{x:0.1,y:0.3,width:0.3,height:0.02},objectIndex:22,rotation:0},bytes=Buffer.from('physical original line');
 proof.correction={match:{line,choice:1,cell:1},image:{id:'physical',sha256:digest(bytes),width:400,height:50,rect:line.rect},raw:JSON.stringify({text:line.text,uncertainties:[]})};
 let actual=bytes,lines=[line];const render=async()=>({...proof.correction.image,bytes:actual});render.positionedLines=async()=>lines;
 assert.equal(await proofs.verifyPositionedImage(proof,unit,render,base),true);actual=Buffer.from('other pixels');assert.equal(await proofs.verifyPositionedImage(proof,unit,render,base),false);
 actual=bytes;lines=[line,{...line,objectIndex:23,rect:{...line.rect,x:0.5}}];assert.equal(await proofs.verifyPositionedImage(proof,unit,render,base),false);
 const one=structuredClone(base);one.views[0].confirmation.uncertainties=[];assert.equal(proofs.uncertainCorrection(one,unit,target,value),null);
 const confident=structuredClone(base);confident.views[0].reading.uncertainties=[];confident.views[0].confirmation.uncertainties=[];assert.equal(proofs.uncertainCorrection(confident,unit,target,value),null);
});
test('uncertain_word_does_not_authorize_changing_an_embedded_substring',()=>{
 const {unit,base}=equalUncertainFixture(),a=base.views[0].reading,b=base.views[0].confirmation;
 a.tables[0][3][1]=b.tables[0][3][1]='По проекту внерельеф рельеф 120 м';b.uncertainties=[...a.uncertainties];
 const target=contracts.planFragmentTargets(unit,base).targets[0];assert.ok(target);
 assert.equal(proofs.uncertainCorrection(base,unit,target,['Работы','По проекту внепокрытие рельеф 120 м','м','']),null);
});

test('partial_composition_with_derived_issues_round_trips_without_new_uncertainties',async()=>{
 const {unit,base}=fixture();base.views[0].reading.visualDescription='diagram 100';base.views[0].confirmation.visualDescription='diagram 200';
 const target=contracts.planFragmentTargets(unit,base).targets[0],{proof}=exampleProof(unit,base,target);
 const result=proofs.composeFragmentReading(unit,base,[proof],scope);assert.equal(result.complete,false);assert.ok(result.composition.issues.length);
 assert.ok(retainedReadingUnit(result,unit,scope));
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'visual-progress-'));try{const cache=createVisualReadingCache(dir);await cache.writeProgress(scope,unit,result);assert.ok(await cache.readProgress(scope,unit));}finally{await fs.rm(dir,{recursive:true,force:true});}
});
test('base_is_saved_before_invalid_refinement_and_real_errors_propagate',async()=>{
 const {unit,base}=fixture(),dir=await fs.mkdtemp(path.join(os.tmpdir(),'visual-progress-'));const cache=createVisualReadingCache(dir);
 const execution={ownerId:scope.ownerId,projectId:scope.projectId,checkActive:async()=>{}};
 try{
  const result=await retainFragmentProgress(unit,scope,base,execution,cache,async checkpoint=>{
   assert.deepEqual(await cache.readProgress(scope,unit),base);
   const invalid=structuredClone(base);invalid.inputHash='2'.repeat(64);await checkpoint(invalid);return invalid;
  });
  assert.equal(result.invalid,true);assert.deepEqual(result.unit,base);assert.deepEqual(await cache.readProgress(scope,unit),base);
  await assert.rejects(()=>retainFragmentProgress(unit,scope,base,{...execution,ownerId:'ffffffff-ffff-4fff-8fff-ffffffffffff'},cache,async()=>base));
  await assert.rejects(()=>retainFragmentProgress(unit,scope,base,execution,cache,async()=>{throw new Error('original region error');}),/original region error/);
  await assert.rejects(()=>retainFragmentProgress(unit,scope,base,{...execution,checkActive:async()=>{throw new Error('cancelled');}},cache,async()=>base),/cancelled/);
  await assert.rejects(()=>retainFragmentProgress(unit,scope,base,execution,{...cache,writeProgress:async()=>{throw new Error('storage failed');}},async()=>base),/storage failed/);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});

test('unverified_old_pixels_cannot_return_a_complete_fallback',async()=>{
 const {unit,base}=fixture(),target=contracts.planFragmentTargets(unit,base).targets[0],{proof}=exampleProof(unit,base,target);
 const previous=proofs.composeFragmentReading(unit,base,[proof],scope);assert.equal(previous.complete,true);
 const wrongRender=async()=>({id:'changed',sha256:digest(Buffer.from('changed')),width:600,height:300,rect:proof.rect,bytes:Buffer.from('changed')});
 assert.equal(await proofs.verifyFragmentImages(previous,unit,scope,wrongRender),false);
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'visual-progress-'));const cache=createVisualReadingCache(dir);
 try {const execution={ownerId:scope.ownerId,projectId:scope.projectId,checkActive:async()=>{}};
  const result=await retainFragmentProgress(unit,scope,previous,execution,cache,async checkpoint=>{
   const fallback=await cache.readProgress(scope,unit);assert.equal(fallback.complete,false);assert.equal(fallback.composition.proofs.length,0);
   const invalid=structuredClone(previous);invalid.inputHash='2'.repeat(64);await checkpoint(invalid);return invalid;
  });
  assert.equal(result.invalid,true);assert.equal(result.unit.complete,false);assert.equal(result.unit.composition.proofs.length,0);
  assert.equal((await cache.readProgress(scope,unit)).complete,false);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});

test('cancellation_during_pixel_recheck_keeps_previous_checkpoint_for_next_attempt',async()=>{
 const {unit,base}=fixture(),target=contracts.planFragmentTargets(unit,base).targets[0];
 const previous=proofs.composeFragmentReading(unit,base,[exampleProof(unit,base,target).proof],scope);
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'visual-checkpoint-')),cache=createVisualReadingCache(dir);
 const execution={ownerId:scope.ownerId,projectId:scope.projectId,checkActive:async()=>{}};
 try{
  await cache.writeProgress(scope,unit,previous);
  const stored=await cache.readProgress(scope,unit);
  assert.equal(stored.composition.proofs.length,1);
  await assert.rejects(()=>retainFragmentProgress(unit,scope,previous,execution,cache,async()=>{
   throw new Error('cancelled before render');
  }),/cancelled before render/);
  assert.deepEqual(await cache.readProgress(scope,unit),stored);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});

function partialEstimateFixture() {
 const {unit,base}=fixture(),view=base.views[0];
 view.reading.text=view.confirmation.text='Printed estimate';
 view.reading.uncertainties=['The independent diagram annotation is unclear'];
 view.reading.tables=[[['סעיף','תיאור','יחידה','כמות','מחיר','סה"כ'],
  ['12.100.2005','הכנה','מטר','2','15','30'],
  ['12.123.456\n7','חפירה','מטר','3','14','42'],
  ['12.300.4005','כיסוי','מטר','2','11','22'],
  ['', 'סה"כ לתשלום', '', '', '', '94']]];
 view.confirmation.tables=structuredClone(view.reading.tables);
 view.confirmation.tables[0][2][0]='12.12.456\n7';
 base.tables=structuredClone(view.reading.tables);
 base.text=unitReadingLiteral(view.reading);base.textHash=view.textHash=digest(base.text);
 view.confirmationHash=digest(unitReadingLiteral(view.confirmation));
 return {unit,base};
}

test('a cropped estimate row resolves a printed code wrap without altering any agreed cell',()=>{
 const {unit,base}=partialEstimateFixture();
 const target=contracts.planFragmentTargets(unit,base).targets.find(t=>t.address.row===2);
 assert.ok(target);
 const row=base.tables[0][2],candidate=['12.123.4567',...row.slice(1)];
 const {image,proof}=exampleProof(unit,base,target,candidate);
 assert.ok(proofs.verifyFragmentProof(proof,scope,unit,base,target,image));
 for(const bad of [
  ['12.124.4567',...row.slice(1)],['12.123.4568',...row.slice(1)],
  ['12.123.456 7',...row.slice(1)],['12.123.4567',...row.slice(1,3),'30',...row.slice(4)]
 ]) {
  const rejected=exampleProof(unit,base,target,bad);
  assert.equal(proofs.verifyFragmentProof(rejected.proof,scope,unit,base,target,rejected.image),null);
 }
});

test('a partially read estimate page can establish header and footer from the same enlarged table',()=>{
 const {unit,base}=partialEstimateFixture();
 const plan=contracts.planFragmentTargets(unit,base);
 const context=plan.targets.find(t=>t.address.kind==='table-row'&&t.anchors.some(a=>a.address.row===0));
 assert.deepEqual(context?.anchors.map(a=>a.address.row),[0,4]);
 const row=base.tables[0][context.address.row];
 const {image,proof}=exampleProof(unit,base,context,row);
 assert.ok(proofs.verifyFragmentProof(proof,scope,unit,base,context,image));
 const composed=proofs.composeFragmentReading(unit,base,[proof],scope);
 assert.deepEqual(composed.views,base.views);
 assert.equal(composed.complete,false);
});


test('all stable priced rows can be confirmed when the diagram leaves the page partial',()=>{
 const {unit,base}=partialEstimateFixture(),view=base.views[0];
 view.confirmation.tables=structuredClone(view.reading.tables);
 view.confirmationHash=digest(unitReadingLiteral(view.confirmation));
 const targets=contracts.planFragmentTargets(unit,base).targets.filter(target=>target.reason===contracts.ESTIMATE_CONTEXT_REASON);
 assert.deepEqual(targets.map(target=>target.address.row),[1,2,3]);
 assert.ok(targets.every(target=>target.anchors.map(anchor=>anchor.address.row).join(',')==='0,4'));
});

test('attests a priced row when independent readers group its printed total differently', async () => {
 const {unit,base}=fixture(),view=base.views[0];
 const header=['סה"כ','תוספת רווח קבלני','מחיר יחידה לאחר הנחה','אחוז הנחה(עפ"י החוזה)','סה"כ',
  'מחיר יחידה','כמות חוזה','יחידה','תיאור עבודה','תאור סעיפים',"מס' סעיף",'חוזה / מחירון',"מס'"];
 const row=['₪ 15,192.58','12.00%','₪ 13,564.80','-20.00%','₪ 16,956.00','₪ 15.70','1,080.00','מ"ר',
  'עבודה','פירוק משטח בטון','51.01.1110','מחירון א','1'];
 const request=['סה"כ לבקשה : ₪ 15,192.58'];
 const quote=['₪ 15,192.58','סה"כ להצעת מחיר:'];
 const blank=Array(header.length).fill('');
 const pad=values=>values.concat(Array(header.length-values.length).fill(''));
 view.reading.text=view.confirmation.text='Printed estimate';
 view.reading.tables=[[header,row,blank],[request],[quote]];
 view.confirmation.tables=[[header,row.with(10,'51.01.110'),blank,pad(request),pad(quote)]];
 view.reading.uncertainties=['The independent diagram annotation is unclear'];
 base.tables=structuredClone(view.reading.tables);
 base.text=unitReadingLiteral(view.reading);
 base.textHash=view.textHash=digest(base.text);
 view.confirmationHash=digest(unitReadingLiteral(view.confirmation));
 const plan=contracts.planFragmentTargets(unit,base);
 const target=plan.targets.find(candidate=>candidate.reason===contracts.STAGED_ESTIMATE_REASON);
 assert.deepEqual(target.anchors.map(anchor=>anchor.id),['table:0:row:0','table:2:row:0']);
 const {proof,image}=exampleProof(unit,base,target,row);
 assert.ok(proofs.verifyFragmentProof(proof,scope,unit,base,target,image));
 assert.equal(proofs.composeFragmentReading(unit,base,[proof],scope).complete,false);
 const physical={text:row[10],rect:{x:0.3,y:0.3,width:0.04,height:0.02},objectIndex:1,rotation:0};
 const renderer=Object.assign(async()=>image,{positionedLines:async()=>[physical]});
 assert.equal(await proofs.verifyPositionedImage(proof,unit,renderer,base),true);
 const mistaken=exampleProof(unit,base,target,row.with(10,'51.01.110')).proof;
 assert.equal(await proofs.verifyPositionedImage(mistaken,unit,renderer,base),false);
 const differentDescription=exampleProof(unit,base,target,row.with(9,'פירוק משטחי בטון')).proof;
 const alternate=structuredClone(differentDescription.readings[0]);
 alternate.blocks[2].value[1]=':סה"כ להצעת מחיר';
 const raw=[JSON.stringify(alternate),proof.raw[1]];
 const pair=proofs.attemptReadings(raw,target);
 const confirmed={...proof,raw,readings:pair.readings,value:pair.values[1]};
 assert.ok(proofs.verifyFragmentProof(confirmed,scope,unit,base,target,image));
 assert.equal(await proofs.verifyPositionedImage(confirmed,unit,renderer,base),false);
 renderer.positionedLines=async()=>[physical,{...physical,text:row[9],objectIndex:2,rect:{...physical.rect,x:0.1}}];
 assert.equal(await proofs.verifyPositionedImage(confirmed,unit,renderer,base),true);
 const wrongAmount=exampleProof(unit,base,target,row.with(0,'₪ 15,192.57')).proof;
 assert.equal(proofs.stagedTextWitness([wrongAmount.value,row],base,target,unit),null);
 renderer.positionedLines=async()=>[physical,{...physical,objectIndex:2}];
 assert.equal(await proofs.verifyPositionedImage(proof,unit,renderer,base),false);

 view.confirmation.tables[0][4][0]='₪ 15,192.59';
 assert.equal(contracts.planFragmentTargets(unit,base).targets.some(candidate=>candidate.reason===contracts.STAGED_ESTIMATE_REASON),false);
});
