import './load-ui.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {documentFixture,documentStates,completePdfReading} from './fixtures.mjs';
import {sourceDocument,visualRegistry,imageRegistry,digest} from '../codex-runtime/visual-reading-fixtures.mjs';
const {DocumentListRow}=await import('../../src/components/documents/DocumentListRow.tsx');
const {DocumentsCatalogView,selectCatalogDocuments}=await import('../../src/components/documents/DocumentsCatalogView.tsx');
const {DocumentSourceView}=await import('../../src/components/documents/DocumentSourceView.tsx');
const {DocumentReadingVersions}=await import('../../src/components/documents/ScreenOfTruthModal.tsx');
const {getDocumentDisplayState}=await import('../../src/components/documents/documentDisplayStatus.ts');
const {documentJobStatusText}=await import('../../src/components/documents/documentDisplayStatus.ts');
const render=(Component,props)=>renderToStaticMarkup(React.createElement(Component,props));
const rowProps={selected:false,processing:false,analysisAvailable:true,onSelect:()=>{},onAnalyze:async()=>{},onPreview:()=>{},onDelete:async()=>{}};

const imageReading=(part,index,overrides={})=>({part,anchor:`${part}#rId${index}:${index}`,mediaName:`word/media/image${index}.png`,sha256:'b'.repeat(64),status:'READ',confidence:92,numericReviewRequired:false,reason:null,...overrides});
const embeddedImageDocument=(overrides={})=>documentFixture('embedded-images',{title:'הוראות.docx',content_hash:'a'.repeat(64),ocr_status:'COMPLETED',extracted_text:'הוראה שלמה עם תמונות בכותרת המסמך.',parsed_json:{source_reading:{version:'docx-image-coverage-v1',complete:false,sourceHash:'a'.repeat(64),expectedImageReferences:3,images:[imageReading('word/header1.xml',1),imageReading('word/header1.xml',2),imageReading('word/header1.xml',3,{status:'REQUIRES_REVIEW',confidence:68,numericReviewRequired:true,reason:'OCR_NUMBERS_REQUIRE_REVIEW'})],issues:[]}},...overrides});
const visibleText=html=>html.replace(/<[^>]+>/g,' ').replace(/\s+/g,' ');

test('an Excel image displays every sheet and cell binding instead of a generic Word part',()=>{
 const locations=[{part:'xl/worksheets/sheet1.xml',anchor:'xl/worksheets/sheet1.xml#drawing1:1#frame1',mediaName:'xl/media/photo.png',sheet:'Measured quantities',cellRange:'A2:C4',frame:1},{part:'xl/worksheets/sheet2.xml',anchor:'xl/worksheets/sheet2.xml#drawing2:1#frame1',mediaName:'xl/media/photo.png',sheet:'Agreed prices',cellRange:'B5:D7',frame:1}],registry=imageRegistry({format:'XLSX',locations});
 registry.units=[{unitId:registry.expectedUnits[0].id,complete:true,text:'יש להשאיר את המעבר פתוח.',textHash:registry.currentTextHash}];
 const document=sourceDocument({title:'source.xlsx',parsed_json:{source_reading:registry}}),text=visibleText(render(DocumentSourceView,{document,fullText:document.extracted_text}));
 for(const value of ['Measured quantities','A2:C4','Agreed prices','B5:D7'])assert.ok(text.includes(value),'Missing actual image location '+value);
});
test('an unread Excel image shows its actual sheet and cell as a reading gap',()=>{
 const locations=[{part:'xl/worksheets/sheet1.xml',anchor:'xl/worksheets/sheet1.xml#drawing1:1#frame1',mediaName:'xl/media/photo.png',sheet:'Site photo',cellRange:'A2:C4',frame:1}],registry=imageRegistry({format:'XLSX',locations,complete:false});
 const document=sourceDocument({title:'source.xlsx',parsed_json:{source_reading:registry}}),text=visibleText(render(DocumentSourceView,{document,fullText:document.extracted_text}));assert.ok(text.includes('Site photo'));assert.ok(text.includes('A2:C4'));assert.match(text,/טרם אומתה/u);
});
test('a completely read photo without letters shows the visual result without a missing-text error',()=>{
 const registry=imageRegistry({text:''}),document=sourceDocument({title:'site.png',extracted_text:'',extracted_text_hash:digest(''),parsed_json:{source_reading:registry,source_reading_visual_descriptions:[{unitId:registry.expectedUnits[0].id,location:registry.expectedUnits[0].locations[0],text:'A construction site with an open route.'}]}});
 const text=visibleText(render(DocumentSourceView,{document,fullText:''}));assert.ok(text.includes('A construction site with an open route.'));assert.ok(!text.includes('אין עדיין טקסט שמור'));assert.ok(text.includes('1 / 1'));assert.match(text,/אינו ציטוט מילולי/u);
});

test('legacy physical PDF coverage still offers visual source reading',()=>{
 const document=documentFixture('physical-only',{title:'physical.pdf',ocr_status:'COMPLETED',extracted_text:'Complete native paragraph.',parsed_json:{source_reading:completePdfReading}});
 const html=render(DocumentSourceView,{document,fullText:document.extracted_text,onCompleteReading:async()=>{}});
 assert.match(visibleText(html),/תוכן התמונות והתרשימים טרם נבדק חזותית/u);assert.match(visibleText(html),/השלמת קריאת המקור/u);
});
test('verified visual reading displays its source units and separate diagram description',()=>{
 const document=sourceDocument(),description='מסלול מעבר שמופיע בתרשים.';document.parsed_json.source_reading_visual_descriptions=[{unitId:'pdf:1',location:{page:1},text:description}];
 const html=render(DocumentSourceView,{document,fullText:document.extracted_text,onCompleteReading:async()=>{}}),text=visibleText(html);
 assert.ok(text.includes('1 / 1'));assert.ok(text.includes(description));assert.match(text,/אינו ציטוט מילולי/u);assert.ok(!html.includes('השלמת קריאת המקור'));
});
test('historical reading is labelled and does not offer rereading over the old quote',()=>{
 const document=sourceDocument({extracted_text:'Previous literal source',extracted_text_hash:digest('Previous literal source')});document.parsed_json.source_reading=visualRegistry({currentTextHash:document.extracted_text_hash});
 const html=render(DocumentSourceView,{document,fullText:document.extracted_text,readingCurrent:false,onCompleteReading:async()=>{}});
 assert.match(visibleText(html),/גרסת הקריאה שאליה מפנה הציטוט/u);assert.ok(html.includes('Previous literal source'));assert.ok(!html.includes('השלמת קריאת המקור'));
});
test('the latest partial reading remains visibly partial and can be continued',()=>{
 const document=sourceDocument({title:'Survey.msg',ocr_status:'REQUIRES_REVIEW',extracted_text:'ELEV 14.271'});
 const html=render(DocumentSourceView,{document,fullText:document.extracted_text,readingCurrent:false,latestPartialReading:true,onCompleteReading:async()=>{}});
 const text=visibleText(html);
 assert.match(text,/מוצגת הקריאה החלקית האחרונה/u);
 assert.match(text,/הקריאה לא הושלמה/u);
 assert.match(text,/השלמת קריאת המקור/u);
 assert.match(text,/ELEV 14\.271/u);
 const versions=[{textHash:digest('Previous')},{textHash:digest('New attempt')}];
 const picker=visibleText(render(DocumentReadingVersions,{versions,value:versions[1].textHash,latestAttemptTextHash:versions[1].textHash,onChange(){}}));
 assert.match(picker,/קריאה שמורה/u);
 assert.match(picker,/קריאה חלקית אחרונה/u);
});
test('document job display distinguishes reading preparation, verified units and analysis',()=>{
 assert.match(documentJobStatusText({state:'RUNNING',operation:'read_source',progress:{phase:'reading',completedUnits:2,totalUnits:5}}),/2 \/ 5/u);
 assert.match(documentJobStatusText({state:'RUNNING',operation:'analyze',progress:{phase:'analysis',completedUnits:0,totalUnits:1}}),/מנתח/u);
});
test('a_verified_image_transcript_remains_visible_when_another_word_part_is_unresolved',()=>{
 const document=sourceDocument();document.parsed_json.source_reading={...visualRegistry(),complete:false,issues:['Unresolved native part'],units:[{unitId:'pdf:1',complete:true,text:document.extracted_text,textHash:document.extracted_text_hash}]};
 const html=render(DocumentSourceView,{document,fullText:'Previous saved document text'});
 assert.match(visibleText(html),/הטקסט שנקרא בתמונות/u);assert.ok(html.includes(document.extracted_text));assert.ok(html.includes('Previous saved document text'));
});
test('a_v2_word_explains_the_unresolved_native_part_even_when_all_images_are_verified',()=>{
 const document=sourceDocument({title:'source.docx'});document.parsed_json.source_reading={...visualRegistry(),format:'DOCX',complete:false,issues:['word/comments.xml:CONTENT_NOT_POSITIONED_BY_PARSER']};
 const html=render(DocumentSourceView,{document,fullText:document.extracted_text});assert.match(visibleText(html),/הערות המסמך.*מיקום הטקסט/u);
});
test('a_saved_conflicting_folio_is_not_counted_or_displayed_as_a_verified_transcript',()=>{
 const document=sourceDocument(),registry=visualRegistry(),bad=registry.expectedUnits[0],first=bad.views[0],second={...first,id:'page:1:enlarged',sha256:'6'.repeat(64),width:200,height:200};
 const proof=(view,text,page=1)=>({viewId:view.id,imageHash:view.sha256,textHash:digest(text),method:'physical-empty',confirmationHash:digest(text),
  emptyPageProof:{version:'rendered-empty-v1',kind:'PAGE_NUMBER_ONLY',page,imageSha256:view.sha256,width:view.width,height:view.height,numberText:text,numberConfidence:96,
   numberBounds:[{x0:45,y0:view.height-8,x1:55,y1:view.height-2}]}});
 Object.assign(bad,{literalHasBody:false,visualHasContent:false,textHash:digest('6'),views:[first,second],verifiedViews:[proof(first,'3'),proof(second,'6')]});
 registry.units=[{unitId:'pdf:1',complete:true,text:'6',textHash:digest('6')}];document.parsed_json.source_reading=registry;
 let html=render(DocumentSourceView,{document,fullText:document.extracted_text});
 assert.ok(visibleText(html).includes('0 / 1'));assert.ok(!html.includes('aria-label="הטקסט שנקרא בתמונות"'));
 assert.ok(html.includes(document.extracted_text));
 const good={...structuredClone(bad),id:'pdf:2',locations:[{page:2}],textHash:digest('3'),verifiedViews:[proof(first,'3',2),proof(second,'3',2)]};
 registry.expectedUnits.push(good);registry.units.push({unitId:'pdf:2',complete:true,text:'3',textHash:digest('3')});
 html=render(DocumentSourceView,{document,fullText:document.extracted_text});const text=visibleText(html);
 assert.ok(text.includes('1 / 2'));assert.ok(text.includes('עמוד 2'));assert.ok(!text.includes('עמוד 1'));
});
test('an_unbound_v2_word_image_is_reported_as_unverified_without_hiding_a_valid_image_for_another_native_gap',()=>{
 const document=sourceDocument({title:'source.docx'}),registry=visualRegistry({format:'DOCX',nativeComplete:false,complete:false,issues:['word/comments.xml:CONTENT_NOT_POSITIONED_BY_PARSER']}),unit=registry.expectedUnits[0];
 unit.kind='DOCX_IMAGE';unit.locations=[{part:'word/document.xml',anchor:'word/document.xml#rId1:1',mediaName:'word/media/image.png'}];
 registry.units=[{unitId:unit.id,complete:true,text:document.extracted_text,textHash:unit.textHash}];document.parsed_json.source_reading=registry;
 let html=render(DocumentSourceView,{document,fullText:document.extracted_text});assert.ok(visibleText(html).includes('1 / 1'));assert.ok(html.includes('aria-label="הטקסט שנקרא בתמונות"'));
 unit.verifiedViews[0].imageHash='9'.repeat(64);
 html=render(DocumentSourceView,{document,fullText:document.extracted_text});assert.ok(visibleText(html).includes('0 / 1'));
 assert.ok(html.includes('aria-label="תמונות שדורשות בדיקה"'));assert.ok(!html.includes('aria-label="הטקסט שנקרא בתמונות"'));
});
test('saved_reading_versions_can_be_selected_from_the_source_window',()=>{
 assert.equal(typeof DocumentReadingVersions,'function');const current='1'.repeat(64),previous='2'.repeat(64);
 const html=render(DocumentReadingVersions,{versions:[{textHash:current},{textHash:previous}],value:previous,onChange:()=>{}});
 assert.match(html,/גרסת הקריאה/u);assert.match(html,/קריאה עדכנית/u);assert.match(html,/קריאה קודמת/u);assert.match(html,new RegExp('<option[^>]*value="'+previous+'"[^>]*selected'));
});

test('an unread Word header image identifies the affected part and numeric review without hiding two read images',()=>{
  const document=embeddedImageDocument();
  const html=render(DocumentSourceView,{document,fullText:document.extracted_text}),text=visibleText(html);
  assert.ok(text.includes('2 / 3'),text);
  assert.match(html,/<ul[^>]*aria-label="תמונות שדורשות בדיקה"/u);
  assert.match(text,/כותרת עליונה.*תמונה 3.*מספרים/u);
  assert.ok(!/תמונה [12] —/.test(text));
  assert.ok(html.includes('data-source-status="EXTRACTION_INCOMPLETE"'));
});

test('completed Word image coverage has a complete count and no unread-image list',()=>{
  const document=embeddedImageDocument({parsed_json:{source_reading:{version:'docx-image-coverage-v1',complete:true,sourceHash:'a'.repeat(64),expectedImageReferences:2,images:[imageReading('word/document.xml',1),imageReading('word/footer1.xml',2)],issues:[]}}});
  const html=render(DocumentSourceView,{document,fullText:document.extracted_text});
  assert.ok(visibleText(html).includes('2 / 2'));
  assert.ok(!html.includes('aria-label="תמונות שדורשות בדיקה"'));
  assert.ok(html.includes('data-source-status="READABLE"'));
});

test('a missing Word image record remains visible as a coverage gap',()=>{
  const document=embeddedImageDocument({parsed_json:{source_reading:{version:'docx-image-coverage-v1',complete:false,sourceHash:'a'.repeat(64),expectedImageReferences:3,images:[imageReading('word/document.xml',1),imageReading('word/document.xml',2)],issues:[]}}});
  const html=render(DocumentSourceView,{document,fullText:document.extracted_text}),text=visibleText(html);
  assert.ok(text.includes('2 / 3'));
  assert.match(text,/חסרות תוצאות קריאה/u);
  assert.ok(html.includes('data-source-status="EXTRACTION_INCOMPLETE"'));
});

test('malformed Word image metadata is reported as unread instead of crashing or appearing complete',()=>{
  const document=embeddedImageDocument({parsed_json:{source_reading:{version:'docx-image-coverage-v1',complete:false,sourceHash:'a'.repeat(64),expectedImageReferences:1,images:[null],issues:[]}}});
  const html=render(DocumentSourceView,{document,fullText:document.extracted_text}),text=visibleText(html);
  assert.ok(text.includes('0 / 1'));
  assert.match(text,/קריאת התמונה לא אומתה/u);
  assert.ok(html.includes('data-source-status="EXTRACTION_INCOMPLETE"'));
});

test('a legacy Word source cannot display unknown image coverage as complete zero of zero',()=>{
  const document=embeddedImageDocument({parsed_json:{}});
  const html=render(DocumentSourceView,{document,fullText:document.extracted_text});
  assert.match(visibleText(html),/מספר התמונות לא אומת/u);
  assert.ok(!visibleText(html).includes('0 / 0'));
});

test('Word image verification for different file bytes cannot be presented as current coverage',()=>{
  const document=embeddedImageDocument({content_hash:'c'.repeat(64)});
  const html=render(DocumentSourceView,{document,fullText:document.extracted_text});
  assert.match(visibleText(html),/אימות התמונות אינו תואם לקובץ השמור/u);
  assert.ok(!visibleText(html).includes('2 / 3'));
  assert.ok(html.includes('data-source-status="EXTRACTION_INCOMPLETE"'));
});

test('duplicate Word image anchors cannot inflate the visible coverage count',()=>{
  const document=embeddedImageDocument({parsed_json:{source_reading:{version:'docx-image-coverage-v1',complete:true,sourceHash:'a'.repeat(64),expectedImageReferences:3,images:[imageReading('word/header1.xml',1),imageReading('word/header1.xml',1),imageReading('word/footer1.xml',2)],issues:[]}}});
  const html=render(DocumentSourceView,{document,fullText:document.extracted_text}),text=visibleText(html);
  assert.ok(text.includes('2 / 3'));
  assert.ok(!text.includes('3 / 3'));
  assert.match(text,/חסרות תוצאות קריאה/u);
  assert.ok(html.includes('data-source-status="EXTRACTION_INCOMPLETE"'));
});

test('unverified Word header and comment placement remains visible even when no image requires review',()=>{
  const document=embeddedImageDocument({parsed_json:{source_reading:{version:'docx-image-coverage-v1',complete:false,sourceHash:'a'.repeat(64),expectedImageReferences:0,images:[],issues:['word/header1.xml:CONTENT_NOT_POSITIONED_BY_PARSER','word/comments.xml:CONTENT_NOT_POSITIONED_BY_PARSER']}}});
  const html=render(DocumentSourceView,{document,fullText:document.extracted_text}),text=visibleText(html);
  assert.match(html,/<ul[^>]*aria-label="חלקים נוספים שדורשים בדיקה"/u);
  assert.match(text,/כותרת עליונה.*מיקום הטקסט/u);
  assert.match(text,/הערות המסמך.*מיקום הטקסט/u);
  assert.ok(!text.includes('CONTENT_NOT_POSITIONED_BY_PARSER'));
  assert.ok(html.includes('data-source-status="EXTRACTION_INCOMPLETE"'));
});

for(const [key,document] of documentStates)test(`document state ${key} retains its existing domain classification and a readable label`,()=>{
  assert.equal(getDocumentDisplayState(document).key,key);
  const html=render(DocumentListRow,{...rowProps,document});
  assert.ok(html.includes(`data-document-state="${key}"`));
  assert.ok(html.includes(document.title));
  assert.match(html,/aria-label="פתיחת/u);
});

test('manual approval never hides an unread page or turns the analysis green',()=>{
  const document=documentStates.find(([key])=>key==='SOURCE_INCOMPLETE')[1];
  const html=render(DocumentSourceView,{document,fullText:document.extracted_text});
  for(const text of ['אושר ידנית','הקריאה לא הושלמה','עמודים שלא נקראו','2'])assert.ok(html.includes(text),text);
  assert.ok(!html.includes('ניתוח הושלם'));
  assert.ok(html.includes('data-source-status="EXTRACTION_INCOMPLETE"'));
});

test('empty PDF page counters remain unknown rather than becoming complete zero of zero',()=>{
  const document=documentFixture('empty-pages',{title:'ריק.pdf',ai_status:'VALIDATED',ocr_status:'COMPLETED',extracted_text:'תוכן חלקי שמור.',parsed_json:{source_reading:{...completePdfReading,totalPages:0,readPages:[],unreadablePages:[]}}});
  const html=render(DocumentSourceView,{document,fullText:document.extracted_text});
  assert.ok(html.includes('מספר העמודים לא אומת'));
  assert.ok(html.includes('הקריאה לא הושלמה'));
});

test('the full long source text remains available beyond the former 16000-character preview',()=>{
  const text='הוראה שמורה במקור\n'.repeat(1700)+'סוף_הטקסט_המלא_לבדיקה';
  const document=documentFixture('long',{ocr_status:'COMPLETED',extracted_text:text});
  const html=render(DocumentSourceView,{document,fullText:text});
  assert.ok(html.includes('סוף_הטקסט_המלא_לבדיקה'));
  assert.equal((html.match(/הוראה שמורה במקור/gu)||[]).length,1700);
});

test('a short finished instruction is not relabelled as a fragment',()=>{
  const document=documentFixture('short',{ocr_status:'COMPLETED',extracted_text:'עצור את העבודה.'});
  const html=render(DocumentSourceView,{document,fullText:document.extracted_text});
  assert.ok(html.includes('data-source-status="READABLE"'));
  assert.ok(!html.includes('data-document-marker="FRAGMENT"'));
});

test('explicit draft and fragment markers remain visible independently of extraction completeness',()=>{
  for(const [text,marker,label]of [['טיוטה\nיש לבדוק את ההוראות.','DRAFT','טיוטה'],['קטע מתוך הוראות הביצוע\nיש לבדוק את ההוראות.','FRAGMENT','קטע מתוך מסמך']]){
    const document=documentFixture(marker,{ocr_status:'COMPLETED',extracted_text:text});
    const html=render(DocumentSourceView,{document,fullText:text});
    assert.ok(html.includes(`data-document-marker="${marker}"`));
    assert.ok(html.includes(label));
    assert.ok(html.includes('אינו הוראה מחייבת מאומתת'));
  }
});

test('status and local search filters never mix categories or modify the loaded records',()=>{
  const docs=[...documentStates.map(([,doc])=>doc),documentFixture('execution',{category:'EXECUTION',title:'C-CE6070_פרוטוקול.txt'})];
  assert.ok(selectCatalogDocuments(docs,'CONTRACT','ALL','').every(doc=>doc.category==='CONTRACT'));
  assert.deepEqual(selectCatalogDocuments(docs,'EXECUTION','ALL','c-ce6070').map(doc=>doc.id),['execution']);
  assert.equal(selectCatalogDocuments(docs,'CONTRACT','VALIDATED','').length,3);
  assert.equal(selectCatalogDocuments(docs,undefined,'ERROR','').length,2);
  assert.equal(docs.length,9);
});

test('an unavailable service blocks analysis with a visible reason but leaves the stored source readable',()=>{
  const html=render(DocumentListRow,{...rowProps,document:documentStates[0][1],analysisAvailable:false,analysisDisabledReason:'חיבור העוזר אינו זמין'});
  assert.ok(html.includes('חיבור העוזר אינו זמין'));
  assert.match(html,/<button[^>]*disabled/u);
  assert.ok(html.includes('פתיחת מקור'));
});

test('catalog read failure offers only another read and never triggers analysis during rendering',()=>{
  let analyses=0,reads=0;
  const html=render(DocumentsCatalogView,{documents:[],category:'CONTRACT',activeFilter:'ALL',uploading:false,processingId:null,selectedId:null,loadError:'לא ניתן לטעון מסמכים כרגע',onSelect:()=>{},onFilter:()=>{},onRetryRead:async()=>reads++,onUpload:async()=>{},onAnalyze:async()=>analyses++,onPreview:()=>{},onDelete:async()=>{}});
  assert.ok(html.includes('לא ניתן לטעון מסמכים כרגע'));
  assert.ok(html.includes('ניסיון נוסף'));
  assert.ok(!html.includes('עדיין אין מסמכים'));
  assert.equal(analyses,0);assert.equal(reads,0);
});

test('source preview failure and unsupported formats keep text available and do not validate on open',()=>{
  let validations=0;
  const document=documentFixture('unsupported',{title:'קובץ_לתצוגה.dwg',ocr_status:'COMPLETED',extracted_text:'טקסט שמור מתוך קובץ הבדיקה.'});
  const html=render(DocumentSourceView,{document,fullText:document.extracted_text,previewKind:'unsupported',previewError:'התצוגה לא נטענה',canValidate:false,validationDisabledReason:'אין תוצאה מאומתת לאישור',onValidate:async()=>validations++});
  assert.ok(html.includes(document.extracted_text));
  assert.ok(html.includes('התצוגה לא נטענה'));
  assert.ok(html.includes('אין תוצאה מאומתת לאישור'));
  assert.equal(validations,0);
});

test('a failed refresh never presents an earlier source as the current full saved text',()=>{
  const document=documentFixture('read-error',{ocr_status:'COMPLETED',extracted_text:'OLD_SOURCE_SENTINEL'});
  const html=render(DocumentSourceView,{document,fullText:document.extracted_text,sourceReadError:'הטקסט העדכני לא נקרא למסך',sourceUrl:'/synthetic-original.pdf',onRetryRead:async()=>{}});
  assert.ok(html.includes('הטקסט העדכני לא נקרא למסך'));
  assert.ok(html.includes('ניסיון נוסף'));
  assert.ok(html.includes('/synthetic-original.pdf'));
  assert.ok(!html.includes('OLD_SOURCE_SENTINEL'));
  assert.ok(!html.includes('הטקסט המלא שנשמר'));
});

test('a catalog source read failure follows the selected document without hiding another source',()=>{
  const documents=[documentFixture('unread-view',{extracted_text:'STALE_SOURCE_SENTINEL'}),documentFixture('current-view',{extracted_text:'CURRENT_SOURCE_SENTINEL'})];
  const props={documents,activeFilter:'ALL',uploading:false,processingId:null,loadError:null,sourceReadErrors:{'unread-view':'הטקסט העדכני לא נקרא למסך'},onSelect:()=>{},onFilter:()=>{},onRetryRead:async()=>{},onUpload:async()=>{},onAnalyze:async()=>{},onPreview:()=>{},onDelete:async()=>{}};
  const stale=render(DocumentsCatalogView,{...props,selectedId:'unread-view'});
  assert.ok(stale.includes('הטקסט העדכני לא נקרא למסך'));
  assert.ok(!stale.includes('STALE_SOURCE_SENTINEL'));
  const current=render(DocumentsCatalogView,{...props,selectedId:'current-view'});
  assert.ok(current.includes('CURRENT_SOURCE_SENTINEL'));
  assert.ok(!current.includes('הטקסט העדכני לא נקרא למסך'));
});
