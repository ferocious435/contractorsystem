import './codex-runtime/load-server.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {digest,sourceDocument,visualRegistry,imageRegistry} from './codex-runtime/visual-reading-fixtures.mjs';
const {loadProjectWritingContext}=await import('../src/utils/project-writing-context-server.ts');
const {createConsultantHandler}=await import('../src/server/ai/handlers/consultant.ts');
const owner='10000000-0000-4000-8000-000000000001',project='30000000-0000-4000-8000-000000000003';
const doc=(id,text,title='פרוטוקול.txt')=>({id,project_id:project,title,extracted_text:text,ocr_status:'COMPLETED',deleted_at:null});
function clientFor(documents, documentColumns, originals=new Map()){
 return {storage:{from(){return {download:async file=>({data:originals.has(file)?new Blob([originals.get(file)]):null,error:null})};}},
 from(table){let start=0,end=Infinity,single=false;const filters=[];
  let unavailableColumn;
  const q={select(columns){if(table==='documents'&&documentColumns)unavailableColumn=columns.split(',').find(column=>!documentColumns.has(column));return q;},eq(k,v){filters.push([k,v]);return q;},is(k,v){filters.push([k,v]);return q;},order(){return q;},range(a,b){start=a;end=b;return q;},maybeSingle(){single=true;return q;},
   then(yes,no){if(unavailableColumn)return Promise.resolve({data:null,error:{code:'42703',message:'Unknown document column '+unavailableColumn}}).then(yes,no);
    const all=(table==='projects'?[{id:project,contractor_id:owner,name:'פרויקט',budget:null}]:table==='documents'?documents:[]).filter(row=>filters.every(([k,v])=>row[k]===v));return Promise.resolve({data:single?all[0]??null:all.slice(start,end+1),count:all.length,error:null}).then(yes,no);}};
  return q;}};
}
test('consultant and ordinary letters can load a project with the migrated documents schema',async()=>{
 const columns=new Set('id,project_id,title,category,extracted_text,extracted_text_hash,parsed_json,ocr_status,storage_bucket,storage_path,file_url,content_hash,created_at,deleted_at'.split(','));
 const quote='מת״מ מאושר עקרונית בכפוף לנספח חתום.';
 const client=clientFor([doc('instruction',quote)],columns);
 for(const includeTopicHistory of [true,false]){
  const context=await loadProjectWritingContext(client,project,owner,'מה נדרש לאישור מת״מ?','',{includeTopicHistory});
  assert.equal(context.sources[0]?.quote,quote);
 }
});
test('a pricing inquiry retains requested contract clauses on adjacent pages before keyword excerpts',async()=>{
 const clauses=[
  '28.1\tמחיר נתיבי ישראל בהנחה של 20%.\nלניתוח מחיר נפרד רווח של לא יותר מ–\t%\t6.',
  '28.2\tעל אף האמור בסעיף 28.1, מנהל הפרויקט רשאי לקבוע מחיר אחר לפי בקשת הקבלן.'
 ];
 const contract={...doc('contract-for-specified-clauses',
  'תנאי מחיר\n'+clauses[0]+'\n-- 1 of 2 --\n'+clauses[1]+'\n28.3\tעניין נוסף.\n-- 2 of 2 --',
  'הסכם הפרויקט.pdf'),category:'CONTRACT',
  parsed_json:{source_reading:{version:'page-coverage-v1',complete:true,totalPages:2,readPages:[1,2],unreadablePages:[]}}};
 const question='מה ההסכם קובע לגבי התעריף והרווח לפי סעיפים 28.1 ו-28.2?';
 const context=await loadProjectWritingContext(clientFor([contract,...Array.from({length:25},(_,i)=>
  doc('price-background-'+i,'תמחור מחיר תעריף ורווח לפי פקודת שינויים.'))]),project,owner,question,'',{includeTopicHistory:true});
 assert.deepEqual(context.sources.slice(0,2).map(source=>[source.quote,source.pageLabel]),[[clauses[0],'1'],[clauses[1],'2']]);
 assert.deepEqual(context.pricingClauseSourceIds,context.sources.slice(0,2).map(source=>source.sourceId));
});
test('a singular Hebrew clause reference retrieves the listed project provisions before nearby excerpts',async()=>{
 const clauses=[
  '28.3\tהמזמין רשאי להטיל על הקבלן לבצע עבודות נוספות.',
  '28.7\tעבודה חריגה תבוצע לאחר אישור מראש של המחיר והכמות.',
  '28.8\tחריג שיבוצע ללא אישור המזמין מראש לא ישולם בדיעבד.'
 ];
 const agreement={...doc('project-agreement',
  '27.1\tמידע כללי על העבודה.\n-- 1 of 3 --\n'+clauses.join('\n')+'\n-- 2 of 3 --\n29.1\tנושא אחר.\n-- 3 of 3 --',
  'הסכם הפרויקט.pdf'),category:'CONTRACT',
  parsed_json:{source_reading:{version:'page-coverage-v1',complete:true,totalPages:3,readPages:[1,2,3],unreadablePages:[]}}};
 const question='לפי הסכם הפרויקט.pdf, הבא את ההוראות על אישור תמחור חריג לפי סעיף 28.3, 28.7, 28.8 בעמוד 2. מה ההבדל מול פקודת שינויים בכתב בסעיף 48?';
 const context=await loadProjectWritingContext(clientFor([agreement]),project,owner,question,'',{includeTopicHistory:true});
 const selected=context.sources.filter(source=>context.pricingClauseSourceIds?.includes(source.sourceId));
 assert.deepEqual(selected.map(source=>[source.documentId,source.pageLabel,source.quote]),
  clauses.map(quote=>['project-agreement','2',quote]));
});
test('a consultant finds English plan labels by exact section numbers along with the related letter and minutes',async()=>{
 const plan=(id,text)=>({...doc(id,text,id+'.pdf'),parsed_json:{source_reading:{version:'page-coverage-v1',complete:true,totalPages:1,readPages:[1],unreadablePages:[]}}});
 const matchingPlan='STORM DRAIN POC near sections 2541 and 2542';
 const docs=[
  plan('nearby-plan','STORM DRAIN POC near sections 25410 and 25420'),
  plan('site-plan',matchingPlan),
  doc('letter','מכתב\nתאריך: 18.03.2025\nהחיבור לניקוז בכביש 74 בחתכים 2541 ו-2542 ממתין לתשובה.','מכתב על חיבור הניקוז.txt'),
  doc('minutes','פרוטוקול\nתאריך: 03.02.2025\nבכביש 74 נדרשת בדיקת המוצא לפני המשך עבודות הניקוז.','פרוטוקול ישיבה.txt'),
  ...Array.from({length:40},(_,i)=>doc('background-'+i,'הנחיה לניקוז כביש אחר. יש לבדוק את המסמכים והתכניות לפני המשך העבודה.'))
 ];
 const question='מה ידוע על חיבור הניקוז בכביש 74 באזור חתכים 2541–2542 לפי התכנית, המכתב והפרוטוקול?';
 const context=await loadProjectWritingContext(clientFor(docs),project,owner,question,'',{includeTopicHistory:true});
 const planExcerpt=context.sources.find(source=>source.documentId==='site-plan');
 assert.equal(planExcerpt?.quote,matchingPlan);
 assert.ok(!context.sources.some(source=>source.documentId==='nearby-plan'));
 assert.ok(context.sources.some(source=>source.documentId==='letter'&&source.quote.includes('ממתין לתשובה')));
 assert.ok(context.sources.some(source=>source.documentId==='minutes'&&source.quote.includes('נדרשת בדיקת המוצא')));
});
test('section references from a dense drawing stay in the context alongside direct correspondence',async()=>{
 const sectionLabels='2541\t2542';
 const drawing='DRAINAGE OVERVIEW\n'+('Offset northing graph. Existing network and elevations. '.repeat(80))
     +'\n'+sectionLabels+'\n'+('Offset northing graph. Existing network and elevations. '.repeat(80));
 const plan={...doc('long-plan',drawing,'layout.pdf'),
  parsed_json:{source_reading:{version:'page-coverage-v1',complete:true,totalPages:1,readPages:[1],unreadablePages:[]}}};
 const others=Array.from({length:40},(_,i)=>doc('other-'+i,'תאריך: 17.01.2025\nבכביש 74 נדונה המשך עבודת הניקוז. החיבור ומיקום התעלה לא נבדקו.'));
 const letter=doc('direct-letter','תאריך: 18.03.2025\nעבודת החיבור לניקוז בכביש 74 תיעצר בחתכים 2541 ו-2542 עד להנחיה.');
 const context=await loadProjectWritingContext(clientFor([...others,letter,plan]),project,owner,
     'מה ידוע על עבודות החיבור לניקוז בכביש 74 ליד חתכים 2541–2542?','',{includeTopicHistory:true});
 assert.ok(context.sources.some(source=>source.documentId==='long-plan'&&source.quote.includes(sectionLabels)));
 assert.ok(context.sources.some(source=>source.documentId==='direct-letter'&&source.quote.includes('תיעצר')));
});
test('a dated letter reference recovers related minutes without treating the date as proof of applicability',async()=>{
 const letter=doc('site-letter','תאריך: 18.03.2025\nחיבור הניקוז בכביש 74 בחתכים 2541 ו-2542 ממתין לתשובה לפי פרוטוקול ישיבה מיום 14.02.25.','מכתב שטח.txt');
 const correct='בדיקת הניקוז ליד התעלה בכביש 74 נדרשת עקב זרימה עליונה, ולהמשך העבודה יש לתאם בדיקת מוצא.';
 const sameDate='בפרויקט אחר מתוכנן גינון לאחר בחירת שתילים.';
 const minutes=doc('cited-minutes','תאריך: 14.02.25\n'+correct,'פרוטוקול ישיבה.txt');
 const distractors=Array.from({length:40},(_,i)=>doc('background-'+i,
  'תאריך: '+(i<20?'10.02.25':'20.02.25')+'\nכביש 74: חיבור הניקוז נבדק. תנאי החיבור לניקוז ליד קטע העבודות ייבדקו שוב.'));
 const context=await loadProjectWritingContext(clientFor([...distractors,letter,minutes,doc('unrelated-minutes','תאריך: 14.02.25\n'+sameDate)]),
  project,owner,'מה ידוע על חיבור הניקוז בכביש 74 באזור חתכים 2541–2542?','',{includeTopicHistory:true});
 assert.ok(context.sources.some(source=>source.documentId==='site-letter'&&source.quote.includes('2541')));
 assert.ok(context.sources.some(source=>source.documentId==='cited-minutes'&&source.quote.includes(correct)));
 assert.ok(!context.sources.some(source=>source.documentId==='unrelated-minutes'));
});
test('a relevant saved source beyond the first database page is available to the question',async()=>{
 const documents=Array.from({length:1000},(_,i)=>doc('doc-'+i,'אין שינויים בגינון.'));
 documents.push(doc('doc-mtm','שינוי מת״מ מותנה בנספח חתום ובאישור בכתב.'));
 const context=await loadProjectWritingContext(clientFor(documents),project,owner,'האם אפשר לבצע מת״מ?');
 assert.ok(context.sources.some(source=>source.documentId==='doc-mtm'));
 assert.equal(context.omittedCount,1000);
});
test('Hebrew acronyms retain the exact original quotation and exclude unrelated common words',async()=>{
 const text='מת״מ מאושר עקרונית בלבד. אין להתחיל בביצוע לפני נספח חתום ואישור בכתב.';
 const context=await loadProjectWritingContext(clientFor([doc('irrelevant','יש לבקש אישור ביטוח.'),doc('mtm',text)]),project,owner,'מה נדרש לאישור מת״מ?');
 assert.equal(context.sources[0].documentId,'mtm');
 assert.equal(context.sources[0].quote,text);
});
test('a Hebrew acronym retrieves the same Latin acronym used in saved project documents',async()=>{
 const text='MTM: אין אישור לפעול עד לחתימה על נספח להסכם ואישור בכתב של התאגיד.';
 const context=await loadProjectWritingContext(clientFor([doc('admin','תנאים לאישור בקשת ביטוח.'),doc('method',text)]),project,owner,'מה התנאים לביצוע מת״מ?');
 assert.equal(context.sources[0].documentId,'method');assert.equal(context.sources[0].quote,text);
});
test('different dated sources for the subject are retained instead of six fragments from one long source',async()=>{
 const docs=Array.from({length:9},(_,i)=>doc('mtm-'+i,`מת״מ: יש לבדוק את התנאים במסמך המקורי מיום ${i+1}.01.2025.`));
 const context=await loadProjectWritingContext(clientFor(docs),project,owner,'מה מצב מת״מ?');
 assert.equal(new Set(context.sources.map(source=>source.documentId)).size,9);
 assert.equal(context.omittedCount,0);
});
test('an explicit draft and a PDF with an unread page remain reading gaps rather than verified sources',async()=>{
 const incomplete={...doc('partial','מת״מ: אישור מותנה.','נספח 15.1.25 (002).pdf'),parsed_json:{source_reading:{version:'page-coverage-v1',complete:false,totalPages:2,readPages:[1],unreadablePages:[2]}}};
 const context=await loadProjectWritingContext(clientFor([doc('draft','טיוטה\nמת״מ: אישור.'),incomplete]),project,owner,'מה מצב מת״מ?');
 assert.equal(context.sources.length,0);
 assert.deepEqual(context.unverified.map(row=>row.documentId).sort(),['draft','partial']);
 assert.equal(context.unverified.find(row=>row.documentId==='partial').title,incomplete.title);
});
test('a new consultant subject keeps its detailed condition despite earlier questions on another subject',async()=>{
 const oldQuestion='מה מתועד במסמך החפיפה על חדרי תאורה, תיאום תכנון התאורה, מיקומי התאורה והתוכנית האחרונה?';
 const detail='| תחנות שאיבה | החלפת המשאבות הוסכמה בכפוף למסמך אחריות חתום. | ממתין לחתימה |';
 const text='מסמך חפיפה\nחדרי תאורה: תיאום תכנון התאורה ומיקומי התאורה עדיין בטיפול.\nתחנות שאיבה: שינוי המשאבות בבדיקה.\n'+('נתוני גינון וריצוף מעודכנים.\n'.repeat(160))+detail+'\n'+('המשך רשימת עבודות תחזוקה.\n'.repeat(60));
 let selected;
 const handler=createConsultantHandler({history:async()=>[{role:'user',content:oldQuestion},{role:'assistant',content:'התאורה בבדיקה.'}],
  load:async(execution,question,previousQuestion)=>selected=await loadProjectWritingContext(clientFor([doc('handover',text)]),project,owner,question,previousQuestion)});
 await handler.execute({question:'לפי מסמך החפיפה, מה הוסכם על החלפת המשאבות בתחנות שאיבה ואיזה מסמך אחריות נדרש?'},{projectId:project,ownerId:owner,generate:async()=>JSON.stringify({body:'יש לברר את מצב ההסכמה ולבקש מסמך חתום.',sourceIds:[],unknowns:[],nextActions:[]})});
 assert.ok(selected.sources.some(source=>source.quote.includes('החלפת המשאבות הוסכמה בכפוף למסמך אחריות חתום.')),'latest subject lost its detailed condition');
 for(const source of selected.sources)assert.ok(text.includes(source.quote));
});
test('a consultant follow-up retains the saved source for the previous subject',async()=>{
 const source='משאבות: החלופה ממתינה למסמך אחריות חתום.';
 const context=await loadProjectWritingContext(clientFor([doc('pump',source)]),project,owner,'אפשר להמשיך?','מה מצב המשאבות?');
 assert.equal(context.sources.length,1);assert.equal(context.sources[0].documentId,'pump');assert.equal(context.sources[0].quote,source);
});

test('analysis_and_writing_use_corrected_source_text_and_its_version',async()=>{
 const text='משאבות: יש להמתין למסמך אחריות חתום.',saved=sourceDocument({project_id:project,title:'הוראות.pdf',deleted_at:null,extracted_text:text,extracted_text_hash:digest(text)});
 saved.parsed_json={source_reading:visualRegistry({currentTextHash:digest(text)}),full_markdown:'Old uncorrected source'};
 const context=await loadProjectWritingContext(clientFor([saved]),project,owner,'מה נדרש למשאבות?');
 assert.equal(context.sources[0].quote,text);assert.equal(context.sources[0].textHash,digest(text));
});
test('a_drawing_is_supplied_as_visual_context_without_becoming_a_literal_quote',async()=>{
 const description='משאבות מחוברות בתרשים למסלול מעבר.',proof=visualRegistry({currentTextHash:digest('')});proof.expectedUnits[0]={...proof.expectedUnits[0],literalHasBody:false,visualHasContent:true};
 const saved=sourceDocument({project_id:project,deleted_at:null,extracted_text:'',extracted_text_hash:digest(''),parsed_json:{source_reading:proof,source_reading_visual_descriptions:[{unitId:'pdf:1',location:{page:1},text:description}]}});
 const context=await loadProjectWritingContext(clientFor([saved]),project,owner,'מה מופיע בתרשים המשאבות?');
 assert.equal(context.sources.length,0);assert.equal(context.visualContext[0].description,description);assert.equal(context.omittedCount,0);
 let prompt;await createConsultantHandler({history:async()=>[],load:async()=>context}).execute({question:'מה בתרשים?'},{projectId:project,ownerId:owner,generate:async input=>{prompt=input.text;return JSON.stringify({body:'התרשים מציג מסלול מעבר.',sourceIds:[],unknowns:[],nextActions:[]});}});
 assert.ok(prompt.includes(description));assert.match(prompt,/never a literal quotation/);
});
test('a saved photo contributes its verified description and actual frame to the selected question context',async()=>{
 const description='משאבות מחוברות בצילום למסלול מעבר.',proof=imageRegistry({text:''}),saved=sourceDocument({title:'צילום משאבות.jpg',project_id:project,deleted_at:null,extracted_text:'',extracted_text_hash:digest(''),parsed_json:{source_reading:proof,source_reading_visual_descriptions:[{unitId:proof.expectedUnits[0].id,location:proof.expectedUnits[0].locations[0],text:description}]}});
 const context=await loadProjectWritingContext(clientFor([saved]),project,owner,'מה מופיע בצילום המשאבות?');assert.deepEqual(context.sources,[]);assert.equal(context.visualContext[0].description,description);assert.equal(context.visualContext[0].location.frame,1);assert.equal(context.visualContext[0].documentId,saved.id);assert.equal(context.omittedCount,0);
});

test('consultant topic history includes later direct rows before large general background',async()=>{
 const question='מה מצב מדידת סחף קרקע ליד קיר כלונסאות במפעל נגב ואיך התקדמה ההנחיה?';
 const docs=Array.from({length:30},(_,i)=>doc('background-'+i,'חוזה\n'+('מדידת סחף קרקע במפעל נגב ליד קיר כלונסאות, כללי תיאום כלליים. '.repeat(100))));
 const early='נדרשת מדידת סחף קרקע ליד קיר כלונסאות.',late='מדידה ליד קיר כלונסאות טרם הועברה. הקבלן הבטיח למסור בימים הקרובים.';
 const other='\n\nתאורה:\n'+('תאורה וריצוף בבדיקה.\n'.repeat(150));
 docs.push(doc('early','פרוטוקול\nתאריך: 14.05.25\n\nמפעל נגב:\n'+early+'\nהקבלן\t21.05.25'+other),doc('late','פרוטוקול\nתאריך: 30.07.25\n\nמפעל נגב:\n'+late+'\nהקבלן\t13.08.25'+other));
 const context=await loadProjectWritingContext(clientFor(docs),project,owner,question,'',{includeTopicHistory:true});
 assert.ok(context.sources.some(source=>source.documentId==='early'&&source.quote.includes(early)));
 assert.ok(context.sources.some(source=>source.documentId==='late'&&source.quote.includes(late)));
 assert.ok(context.sources.some(source=>source.documentId==='late'&&source.quote.includes('30.07.25')));
 assert.ok(context.sources.length<=32);assert.ok(context.sources.reduce((sum,source)=>sum+source.quote.length,0)<=32000);
 for(const source of context.sources)assert.ok(docs.find(doc=>doc.id===source.documentId).extracted_text.includes(source.quote));
});
test('topic history retains draft and unread-page gaps and does not date an undated source from upload time',async()=>{
 const text='מפעל נגב:\nנדרשת מדידת סחף קרקע ליד קיר כלונסאות.';
 const partial={...doc('partial',text,'מדידה.pdf'),parsed_json:{source_reading:{version:'page-coverage-v1',complete:false,totalPages:2,readPages:[1],unreadablePages:[2]}}};
 const docs=[doc('draft','טיוטה\n'+text),partial,{...doc('undated',text,'פרוטוקול 01.01.2099.txt'),created_at:'2099-01-01T00:00:00Z'}];
 const context=await loadProjectWritingContext(clientFor(docs),project,owner,'מה מצב מדידת סחף קרקע ליד קיר כלונסאות במפעל נגב?','',{includeTopicHistory:true});
 assert.ok(!context.sources.some(source=>['draft','partial'].includes(source.documentId)));
 assert.ok(['draft','partial'].every(id=>context.unverified.some(source=>source.documentId===id)));
 assert.ok(context.unverified.some(source=>source.documentId==='undated'&&/תאריך|מועד/u.test(source.reason)));
});

test('Hebrew query variants cannot crowd the concrete instruction history out of the source cap',async()=>{
 const question='מה מתועד בנושא ניקוז מפעל נגב ומדידת אזורי סחף הקרקע ליד קיר הכלונסאות? הסבר איך ההנחיות התקדמו עם הזמן ומה עדיין לא הוכח כבוצע. הבדל בין טענת צד לבין הנחיה ותן הפניות למקורות. האם יש בסיס לראות את הנושא כסגור?';
 const docs=Array.from({length:20},(_,i)=>doc('spec-'+i,'תאריך: 1.1.20\n\nכלונסאות:\nהפניות ופניות לסעיפי מפרט ניקוז וקירות כלונסאות, בהתאם לסוג הקרקע.'));
 for(const [i,date] of ['1.5.25','14.5.25','21.5.25','28.5.25','24.6.25','1.7.25','30.7.25'].entries())docs.push(doc('history-'+i,'פרוטוקול\nתאריך: '+date+'\n\nמפעל נגב:\nהקבלן טרם הגיש את מדידת אזורי סחף הקרקע כנדרש. הנושא מעוכב ועל הקבלן להמציא את הנתונים לפיקוח.'));
 const context=await loadProjectWritingContext(clientFor(docs),project,owner,question,'',{includeTopicHistory:true});
 for(let i=0;i<7;i++)assert.ok(context.sources.some(source=>source.documentId==='history-'+i&&source.quote.includes('מדידת אזורי סחף הקרקע')),'missing actual topic history '+i);
 assert.ok(context.sources.length<=32);
});

test('a precise current acronym is not displaced by a large previous topic',async()=>{
 const docs=Array.from({length:30},(_,i)=>doc('lighting-'+i,'תאריך: '+(i+1)+'.1.25\n\nתאורה:\nתכנון התאורה ומיקומי המנורות עדיין בטיפול.'));
 docs.push(doc('method','MTM: יש להמתין למסמך אחריות חתום ואישור בכתב.'));
 const context=await loadProjectWritingContext(clientFor(docs),project,owner,'מה מצב מת״מ?','מה מצב תכנון התאורה ומיקומי המנורות? מוצגת ההיסטוריה.',{includeTopicHistory:true});
 assert.equal(context.sources[0].documentId,'method');
});

test('consultant saves source-backed supply and laying rows with the accepted answer',async()=>{
 const body='כתב כמויות לביצוע\nסעיף תיאור יחידה כמות מחיר סה"כ\nהמחירים ללא מע"מ\nדחיקת צינורות פיברגלס בשיטת Micro Tunneling בקוטר 450 מ"מ 57.91.0016\nאספקת הצינורות נמדדת בנפרד\n496,551.00 3,310.34 150.00 מטר\nאספקה בלבד של צינורות GRP בקוטר 450 מ"מ 57.91.0022\n402,085.50 2,680.57 150.00 מטר';
 const boq=doc('boq',body,'כתב כמויות לביצוע.txt');boq.category='CONTRACT';
 const instruction='מכתב: ברחוב יהלום יש לבצע דחיקת צינורות GRP בקוטר 450 מ"מ.';
 const documents=[boq,doc('instruction',instruction,'מכתב.txt')];
 const handler=createConsultantHandler({history:async()=>[],load:async(e,q)=>loadProjectWritingContext(clientFor(documents),project,owner,q,'',{includeTopicHistory:true})});
 const result=await handler.execute({question:'מה הבסיס לביצוע ברחוב יהלום?'},{projectId:project,ownerId:owner,generate:async()=>JSON.stringify({body:'המכתב מורה לבצע את העבודה. [S1]',sourceIds:['S1'],unknowns:[],nextActions:[]})});
 assert.equal(result.result.boqRows?.length,2,'saved answer must carry both original BOQ rows');
 assert.deepEqual(result.result.boqRows.map(row=>row.unitPrice),[3310.34,2680.57]);
 assert.ok(result.result.details.includes('3310.34'));assert.ok(result.result.details.includes('2680.57'));
 assert.ok(Number.isFinite(Date.parse(result.result.answeredAt)));assert.deepEqual(result.effects,[]);
 const ordinary=await loadProjectWritingContext(clientFor(documents),project,owner,'מה הבסיס לביצוע ברחוב יהלום?');assert.equal(ordinary.boqRows,undefined);
 await assert.rejects(()=>handler.execute({question:'מה הבסיס לביצוע ברחוב יהלום?'},{projectId:project,ownerId:owner,generate:async()=>JSON.stringify({body:'יש לשלם 999999 ₪.',sourceIds:[],unknowns:[],nextActions:[]})}));
});

test('conditional contractor reply is saved distinctly and remains immutable on catalogue reload',async()=>{
 const {selectConsultantBoqRows}=await import('../src/utils/consultant-boq.ts');
 const {createConsultantBoqRevisionReader}=await import('../src/server/ai/consultant-boq-revisions.server.ts');
 const {savedConsultantBoqRows,consultantBoqRowKey}=await import('../src/utils/consultant-result.ts');
 const text='כתב כמויות לביצוע\nמספר כתב כמויות: A; מהדורה: one\nסעיף תיאור יחידה כמות מחיר סה"כ\nהמחירים ללא מע"מ\nדחיקת צינורות GRP בקוטר 450 מ"מ 57.91.0016\n496,551.00 3,310.34 150.00 מטר\nאספקה בלבד של צינורות GRP בקוטר 450 מ"מ 57.91.0022\n402,085.50 2,680.57 150.00 מטר';
 const a=doc('boq-a',text,'כתב כמויות.txt');a.content_hash='a';a.extracted_text_hash=digest(text);
 const proposal='הקבלן מציע דחיקת צינורות GRP בקוטר 450 מ"מ. התשובה: מאושר עקרונית בכפוף לנספח חתום, ללא אישור לתוספת תשלום.';
 const documents=[a,doc('proposal',proposal,'מכתב.txt')];let prompt;
 const handler=createConsultantHandler({history:async()=>[],load:async(e,q)=>loadProjectWritingContext(clientFor(documents),project,owner,q,'',{includeTopicHistory:true})});
 const prepared=await handler.execute({question:'מה הוסכם על הצעת הקבלן לדחיקת צינורות GRP בקוטר 450 מ"מ?'},{projectId:project,ownerId:owner,generate:async input=>{prompt=input.text;return JSON.stringify({body:'הקבלן הציע את השינוי. התשובה היא הסכמה עקרונית בכפוף לנספח חתום, ללא אישור לתוספת תשלום.',sourceIds:[],unknowns:[],nextActions:[]});}});
 assert.ok(prompt.includes('מאושר עקרונית בכפוף לנספח חתום')); assert.match(prompt,/A direct instruction/);assert.match(prompt,/Preserve every source identifier/);
 assert.match(prepared.result.response,/בכפוף לנספח חתום/);assert.equal(prepared.result.boqRows.length,2);
 const saved=structuredClone(prepared.result),conversation='40000000-0000-4000-8000-000000000004';
 const good={id:'50000000-0000-4000-8000-000000000005',projectId:project,kind:'consultant',conversationId:conversation,clientContextId:conversation,state:'SUCCEEDED',result:prepared.result};
 const legacy={...good,id:'legacy',result:{response:'old exact answer'}};
 const jobs=[good,legacy,{...good,id:'failed',state:'FAILED'},{...good,id:'other',projectId:'other'},{...good,id:'other-conversation',conversationId:'other'},{...good,id:'wrong-kind',kind:'pricing'}];
 const newText=text.replace('מהדורה: one','מהדורה: two').replace('3,310.34','4,000.00').replace('496,551.00','600,000.00')+'\nכתב כמויות A מהדורה two מחליף את כתב כמויות A מהדורה one.';documents.push({...doc('new',newText,'מהדורה חדשה.txt'),content_hash:'new',extracted_text_hash:digest(newText)});
 const reader=createConsultantBoqRevisionReader({authenticate:async()=>owner,client:()=>clientFor(documents),store:()=>({listOwned:async(o,p,k,c)=>{assert.deepEqual([o,p,k,c],[owner,project,'consultant',conversation]);return jobs;}})});
 const request=()=>new Request(`http://localhost/api/chat/boq-revisions?projectId=${project}&conversationId=${conversation}`);
 const response=await reader(request());assert.equal(response.status,200);assert.equal(response.headers.get('Cache-Control'),'no-store');const opened=await response.json();
 assert.deepEqual(opened.jobs.map(job=>job.jobId),[good.id,'legacy']);assert.equal(opened.availability,'AVAILABLE');assert.deepEqual(opened.jobs[1].rows,[]);
 assert.equal(opened.jobs[0].rows[0].rowKey,consultantBoqRowKey(saved.boqRows[0]));assert.equal(opened.jobs[0].rows[0].comparison.status,'REPLACED');assert.equal(opened.jobs[0].rows[0].comparison.currentRow.unitPrice,4000);assert.equal(opened.jobs[0].rows[0].comparison.editionHistory.length,1);
 assert.deepEqual(prepared.result,saved);assert.deepEqual(legacy.result,{response:'old exact answer'});
 const corrupt={boqRows:[null,{}, {...saved.boqRows[0],unitPrice:999},saved.boqRows[1]]};assert.equal(savedConsultantBoqRows(corrupt).length,1);
 const failingClient=()=>({from(table){if(table==='documents')throw new Error('offline');return clientFor(documents).from(table);}});
 const fallback=await createConsultantBoqRevisionReader({authenticate:async()=>owner,client:failingClient,store:()=>({listOwned:async()=>[good]})})(request());
 const unavailable=await fallback.json();assert.equal(unavailable.availability,'UNAVAILABLE');assert.deepEqual(unavailable.jobs[0].rows[0].originalRow,saved.boqRows[0]);assert.equal(unavailable.jobs[0].rows[0].comparison,null);
 const empty=await createConsultantBoqRevisionReader({authenticate:async()=>owner,client:()=>clientFor([]),store:()=>({listOwned:async()=>[]})})(request());assert.deepEqual((await empty.json()).jobs,[]);
 const denied=await createConsultantBoqRevisionReader({authenticate:async()=> 'another-owner',client:()=>clientFor(documents),store:()=>{throw new Error('must not list');}})(request());assert.equal(denied.status,403);
 assert.equal((await reader(new Request(`http://localhost/?projectId=${project}&conversationId=invalid`))).status,400);
 const unsigned=await createConsultantBoqRevisionReader({authenticate:async()=>{const {BusinessAiError}=await import('../src/server/ai/contracts.ts');throw new BusinessAiError('AI_UNAUTHORIZED','login',401);}})(request());assert.equal(unsigned.status,401);
});

if(process.env.CONSULTANT_BOQ_FIXTURES){
 test('saved real catalogue selects all four original BOQ rows within the shared evidence budget',async()=>{
  const {readFile}=await import('node:fs/promises');const {join}=await import('node:path');
  const documents=JSON.parse(await readFile(join(process.env.CONSULTANT_BOQ_FIXTURES,'project-documents.json'),'utf8'));
  const request=JSON.parse(await readFile(join(process.env.CONSULTANT_BOQ_FIXTURES,'request.json'),'utf8'));
  const mapped=documents.map(document=>({...document,project_id:project,deleted_at:null}));
  const context=await loadProjectWritingContext(clientFor(mapped),project,owner,request.question,'',{includeTopicHistory:true});
  assert.equal(context.boqRows.length,4);const {savedConsultantBoqRows}=await import('../src/utils/consultant-result.ts');assert.equal(savedConsultantBoqRows({boqRows:context.boqRows}).length,4);assert.ok(context.sources.length<=32);assert.ok(context.sources.reduce((sum,source)=>sum+source.quote.length,0)<=32000);
  for(const row of context.boqRows)assert.ok(context.sources.some(source=>source.documentId===row.documentId&&source.quote.includes(row.quote)));
  if(process.env.CONSULTANT_BOQ_PAYMENT_DOCUMENT){
   const appendix=mapped.find(document=>document.id===process.env.CONSULTANT_BOQ_PAYMENT_DOCUMENT);assert.ok(appendix);
   for(const pattern of [/לא\s+תשולם[^\n]*תוספת/u,/(?:קבלן|הקבלן)[^\n]*בקשה/u,/המזמינה[^\n]*בכפוף/u])assert.ok(context.sources.some(source=>source.documentId===appendix.id&&pattern.test(source.quote)),'the current question must retain the payment condition, initiative and conditional reply without establishing signature');
  }
 });
}

test('annex authority questions retain a short signing instruction on its own physical page',async()=>{
 const instruction='•\tקידוח בדחיקה\t-\tהקבלן נדרש היה לחתום על נספח ההסכם ולהגיש ניתוח מחיר עד ליום\n22.05.2025. עד להשלמת הדרישות לא תאושר העבודה.';
 const text='פרוטוקול\n24.06.25\n\n-- 1 of 3 --\n\n'+('בדיקות תשתית ואטימות ישנות.\n'.repeat(115))+instruction+
  '\n•\tצילומי מצלמות\t-\tבדיקה כללית.\n\n-- 2 of 3 --\n\nעדכון רחוב ספיר ושיטה לדיון.\n\n-- 3 of 3 --';
 const minutes={...doc('protocol',text,'פרוטוקול.pdf'),parsed_json:{source_reading:{version:'page-coverage-v1',
   complete:true,totalPages:3,unreadablePages:[],readPages:[1,2,3]}}};
 const query='איזו שיטה להנחת קו הביוב הוצעה ברחוב ספיר, ובאיזה מסמך יש אישור שהגרסה הזאת של נספח החוזה נכנסה לתוקף?';
 const context=await loadProjectWritingContext(clientFor([minutes]),project,owner,query,'',{includeTopicHistory:true});
 assert.ok(context.sources.some(item=>item.documentId===minutes.id&&item.pageLabel==='2'&&item.quote?.includes(instruction)));
});

test('related annexes can expose a matching embedded image without promoting partial document text',async()=>{
 const imageHash=digest('embedded technical image');
 const otherHash=digest('another technical image');
 function annex(id,hashAlias,content){
  const sourceHash=digest(id);
  return {...doc(id,'נספח שינוי שיטת קידוח להנחת קו הביוב ברחוב ספיר.',id+'.docx'),
   content_hash:sourceHash,storage_path:'contract/'+id+'.docx',ocr_status:'REQUIRES_REVIEW',
   parsed_json:{source_reading:{version:'docx-image-coverage-v1',sourceHash:content??sourceHash,complete:false,expectedImageReferences:1,images:[
    {anchor:'word/document.xml#rId2:1',part:'word/document.xml',mediaName:'word/media/image1.png',paragraph:3,sha256:hashAlias,status:'REQUIRES_REVIEW'},
   ]}}};
 }
 const inputs=[annex('earlier',imageHash),annex('revised',imageHash),annex('different',otherHash),annex('obsolete',imageHash,digest('old bytes'))];
 const query='מה הוצע להנחת קו הביוב ברחוב ספיר ומה תוקף נספח החוזה?';
 const context=await loadProjectWritingContext(clientFor(inputs),project,owner,query,'',{includeTopicHistory:true});
 assert.deepEqual(context.sharedEmbeddedImages?.flatMap(group=>group.map(item=>item.title)).sort(),['earlier.docx','revised.docx']);
 assert.deepEqual(context.sources,[]);
 assert.ok(context.unverified.some(item=>item.documentId==='revised'));
});

test('consultant compares exact XLSX rows while a workbook issue remains open', async t=>{
 const previousKey=process.env.SUPABASE_SERVICE_ROLE_KEY;
 process.env.SUPABASE_SERVICE_ROLE_KEY='local-xlsx-reading-test';
 t.after(()=>{if(previousKey===undefined)delete process.env.SUPABASE_SERVICE_ROLE_KEY;else process.env.SUPABASE_SERVICE_ROLE_KEY=previousKey;});
 const {assembleDocumentReading,createReadingPatch}=await import('../src/utils/document-reading-history.ts');
 const id1='10000000-0000-4000-8000-000000000041',id2='10000000-0000-4000-8000-000000000042';
 const workbook=(id,title,amount)=>{
  const text='מצב הבדיקה נשמר לקובץ זה.',hash=digest(id);
  const row=(n,cells)=>({sheet:'שינויים ודוחות',row:n,cells:Object.entries(cells).map(([column,[kind,value]])=>({address:column+n,kind,value}))});
  const rows=[
   row(8,{A:['text',"מס'"],B:['text','תיאור העבודה'],C:['text','סה״כ קבלן'],D:['text',id===id1?'מחיר לפי בדיקת מנהל הפרויקט':'סה״כ פיקוח']}),
   row(21,{A:['number','43'],B:['text','פירוק מעקה קיים בכביש 74'],C:['number','6000'],D:['number',amount]})
  ];
  const saved={...doc(id,text,title),storage_path:project+'/'+title,content_hash:hash,extracted_text_hash:digest(text),ocr_status:'REQUIRES_REVIEW'};
  const manifest={sourceHash:hash,manifestHash:digest(title),format:'XLSX',nativeText:text,nativeVerification:{version:'xlsx-source-v2',complete:false,rows},
   units:[],issues:['Image requires review'],assembly:[{kind:'native',text}]};
  const reading=assembleDocumentReading(manifest,[],{projectId:project,ownerId:owner,documentId:id,sourceHash:hash});
  reading.verification.createdBy={jobId:'10000000-0000-4000-8000-000000000005',rulesVersion:'visual-reading-rules-v2',profileRevision:1};
  return {...saved,...createReadingPatch(saved,reading)};
 };
 const first=workbook(id1,'יומן בדיקה.xlsx','6000');
 const second=workbook(id2,'יומן מעקב.xlsx','6002.25');
 const third=workbook('10000000-0000-4000-8000-000000000043','מקור שהוחלף.xlsx','9999');
 third.content_hash=digest('different original');
 const fourth=workbook('10000000-0000-4000-8000-000000000044','מקור ישן.xlsx','9998');
 delete fourth.parsed_json.source_reading.xlsx;
 const question='מה ההבדל בין הטבלאות בדרישה מספר 43 לפירוק מעקה בכביש 74, והאם ידוע בסיס המע״מ?';
 const changedWorkbook=workbook('10000000-0000-4000-8000-000000000046','קובץ ששונה במחסן.xlsx','9997');
 const alteredId='10000000-0000-4000-8000-000000000047', altered=workbook(alteredId,'מעקב ששונה.xlsx','9996');
 const proof=altered.parsed_json.source_reading.xlsx;
 proof.rows[1].cells[3].value='10000';
 proof.rowsHash=digest(JSON.stringify(proof.rows.map(row=>[row.sheet,row.row,row.cells.map(cell=>[cell.address,cell.value,cell.kind,cell.formula??null])])));
 const originals=new Map([[first.storage_path,id1],[second.storage_path,id2],[changedWorkbook.storage_path,'Changed bytes'],[altered.storage_path,alteredId]]);
 const client=clientFor([first,second,third,fourth,changedWorkbook,altered],undefined,originals);
 const load=()=>loadProjectWritingContext(client,project,owner,question,'',{includeTopicHistory:true});
 const regular=await loadProjectWritingContext(client,project,owner,'מה נדרש לבצע בפירוק מעקה בכביש 74?','',{includeTopicHistory:true});
 assert.equal(regular.xlsxAmounts,undefined);
 const context=await load();
 assert.deepEqual(context.xlsxAmounts.observations.map(({documentId,row,headerRow})=>[documentId,row,headerRow]),[[id1,21,8],[id2,21,8]]);
 assert.equal(context.xlsxAmounts.supervisorDifference.amount,'2.25');
 assert.ok(context.unverified.some(source=>source.documentId===id1));
 assert.ok(context.unverified.some(source=>source.documentId===id2));
 assert.ok(context.unverified.some(source=>source.documentId===changedWorkbook.id&&source.reason.includes('גרסת קובץ המקור לא אומתה')));
 const handler=createConsultantHandler({load,history:async()=>[]});
 const {result}=await handler.execute({question},{projectId:project,generate:async()=>{throw Error('Structured workbook comparison must not guess using a model');}});
 assert.match(result.response,/6,002\.25/u);
 assert.match(result.response,/2\.25/u);
 assert.match(result.response,/מע״מ.*לא/u);
 assert.deepEqual(result.xlsxSources.map(({documentId,row,headerRow})=>[documentId,row,headerRow]),[[id1,21,8],[id2,21,8]]);
 assert.equal(first.ocr_status,'REQUIRES_REVIEW');
 assert.equal(second.ocr_status,'REQUIRES_REVIEW');
});
