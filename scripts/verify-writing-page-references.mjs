import test from 'node:test';
import assert from 'node:assert/strict';
import {validateWritingResult} from '../src/utils/business-writing-result.ts';

const source=(sourceId,pageLabel,extra={})=>({sourceId,pageLabel,documentId:sourceId,title:'מסמך שמור',
 quote:'העבודה והאספקה נמדדות בנפרד.',basis:'DOCUMENT',status:'VERIFIED',manualNote:null,...extra});
const facts={kind:'consultant',projectName:'פרויקט',userText:'בדוק את ההנחיות.',sources:[source('S9','137'),source('S11','138'),source('S12','17')]};
const result=(body,extra={})=>({body,sourceIds:['S9','S11','S12'],unknowns:[],nextActions:[],...extra});
const validate=(raw,context=facts)=>validateWritingResult(JSON.stringify(raw),context);

for(const separator of [',','.','/',':','-','‐','‑','‒','–','—','―','，','．','／','：','－'])test(`a page cannot mask the prefix of a numeric token joined with ${separator}`,()=>{
 const context={...facts,sources:[source('S9','137',{quote:'סעיף 5 עוסק בבדיקה.'})]};
 const body=`ניתן לבדוק בעמוד 137${separator}5 [S9].`;
 assert.throws(()=>validate(result(body,{sourceIds:['S9']}),context),error=>error.code==='AI_FACT_UNVERIFIED');
 assert.deepEqual(validate(result('ניתן לבדוק בעמוד 137, לפי המקור [S9].',{sourceIds:['S9']}),context),
  result('ניתן לבדוק בעמוד 137, לפי המקור [S9].',{sourceIds:['S9']}));
});
for(const unit of ['מ"מ','מ״מ','ס"מ','ס״מ','mm','cm','מטרים','m','m²','מ"ר','מ״ק','יחידות','יח׳','pcs','kg'])test(`a dimension or quantity in ${unit} cannot borrow a page number`,()=>{
 for(const body of [`הקוטר הוא עמ׳ 137 ${unit} [S9].`,`נדרש עמ׳ 137 ${unit} [S9].`]){
  assert.throws(()=>validate(result(body)),error=>error.code==='AI_FACT_UNVERIFIED',body);
 }
});
test('an explicit dimension cannot be disguised as a page even with no following unit',()=>{
 assert.throws(()=>validate(result('הקוטר הוא עמ׳ 137 [S9].')),error=>error.code==='AI_FACT_UNVERIFIED');
});

test('explicit Hebrew page references retain the exact consultant answer and source selection',()=>{
 const raw=result('ניתן לבדוק במסמך, עמ׳ 137, ובמסמך הנוסף, עמ׳ 17. [S9, S12]\n• באותם מסמכים, עמ׳ 138 ועמ׳ 17 בהתאמה. [S11, S12]',
  {unknowns:['יש לברר את המעמד בעמוד 137 [S9].'],nextActions:["מוצע לבדוק בעמ' 138 (S11)."]});
 assert.deepEqual(validate(raw),raw);
});
test('a page reference requires the exact selected verified document source in the same paragraph',()=>{
 for(const raw of [
  result('ניתן לבדוק בעמוד 138 [S9].'),
  result('ניתן לבדוק בעמוד 999 [S9].'),
  result('ניתן לבדוק בעמוד 137.\n\nנדרש בירור [S9].'),
  result('ניתן לבדוק בעמוד 137 [S9].',{sourceIds:['S11']}),
 ])assert.throws(()=>validate(raw),error=>/^AI_/.test(error.code));
 for(const extra of [{status:'REQUIRES_VERIFICATION'},{basis:'MANUAL'},{documentId:null}]){
  assert.throws(()=>validate(result('ניתן לבדוק בעמוד 137 [S9].',{sourceIds:['S9']}),{...facts,sources:[source('S9','137',extra)]}),error=>/^AI_/.test(error.code));
 }
});
test('known pages never whitelist separate quantities amounts locations or codes in the same paragraph',()=>{
 for(const body of [
  'ניתן לבדוק בעמוד 137 [S9]. נדרשים 137 צינורות.',
  'ניתן לבדוק בעמוד 137 [S9]. יש לשלם 137 ₪.',
  'ניתן לבדוק בעמוד 137 [S9]. מגרש 137 נכלל.',
  'ניתן לבדוק בעמוד 137 [S9]. קוד 137 מחייב.',
  'קוד עמ׳ 137 חל [S9].',
  'הכמות היא עמ׳ 137 [S9].',
  'נדרש עמ׳ 137 מטר [S9].',
  'יש לשלם עמ׳ 137 ₪ [S9].',
  'ניתן לבדוק בעמוד 137.5 [S9].',
  'קודעמוד 137 [S9].',
  '9עמוד 137 [S9].',
 ])assert.throws(()=>validate(result(body)),error=>/^AI_/.test(error.code),body);
});
test('literal quotations still require the page reference to occur verbatim in the source quote',()=>{
 assert.throws(()=>validate(result('נכתב: "עמ׳ 137" [S9].')),error=>error.code==='AI_QUOTE_UNVERIFIED');
});
test('page metadata does not change letter fact validation',()=>{
 assert.throws(()=>validate({body:'ניתן לבדוק בעמוד 137 [S9].',sourceIds:['S9']},{...facts,kind:'letter'}),error=>error.code==='AI_FACT_UNVERIFIED');
});

test('a cited protocol page before a colon survives without borrowing a numeric suffix',()=>{
 const raw=result('• בפרוטוקול, עמוד 137: הדיון נמשך. [S9]',{sourceIds:['S9']});
 assert.deepEqual(validate(raw),raw);
 for(const suffix of [':5',': 5',': 5 מטר']){
  assert.throws(()=>validate(result('פרוטוקול, עמוד 137'+suffix+' [S9].',{sourceIds:['S9']})),error=>error.code==='AI_FACT_UNVERIFIED');
 }
});

test('page references stay with the same list item',()=>{
 const raw=result('ממצאים:\n• עמוד 137: נותר פתוח. [S9]\n• עמוד 138: נותר במעקב. [S11]',{sourceIds:['S9','S11']});
 assert.deepEqual(validate(raw),raw);
 assert.throws(()=>validate({...raw,body:raw.body.replace('עמוד 137','עמוד 138')}),error=>error.code==='AI_FACT_UNVERIFIED');
});
