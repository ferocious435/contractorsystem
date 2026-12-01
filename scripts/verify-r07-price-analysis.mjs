import assert from 'node:assert/strict';
import test from 'node:test';
import { createConsultantHandler } from '../src/server/ai/handlers/consultant.ts';
import { createLetterHandler } from '../src/server/ai/handlers/letter.ts';
import { consultantDisplay } from '../src/utils/consultant-result.ts';
import { asksForPricingAuthority } from '../src/utils/writing-context-query.ts';
import { letterTextDownload } from '../src/utils/correspondence-download.ts';
import { proposedPriceFromLetter } from '../src/utils/proposed-price.ts';
import { summarizeIndividualPricing } from '../src/components/features/pricing-ledger/utils/individualPricing.ts';

const projectId = '832c08d0-8c5d-4d63-9da7-bd301ab3bb83';
const documentId = 'b06725b3-3fa6-4e48-a879-56d440498a70';
const textHash = 'a'.repeat(64);
const quote = '51.01.2244 פירוק מדרכה בכביש 74 מ״ר 32.5 27.35 888.88';
const source = {
  sourceId: 'S1', documentId, textHash, quote, title: 'כתב כמויות', pageLabel: '5',
  basis: 'DOCUMENT', status: 'VERIFIED', manualNote: null,
};
const row = {
  documentId, textHash, quote, itemCode: '51.01.2244', scope: 'פירוק מדרכה בכביש 74',
  quantity: 32.5, unit: 'm2', unitPrice: 27.35, total: 888.88, vatBasis: null,
  binding: {status: 'VERIFIED'},
};
const context = {
  project: {id: projectId, name: 'פרויקט בדיקה'}, sources: [source],
  boqRows: [row], unverified: [], omittedCount: 0,
  money: {scope: 'PROJECT', baseNet: null, variations: summarizeIndividualPricing([])},
};
const estimate = {title: 'גדר', page: 1, rows: [], subtotal: 17640, complete: true, sources: []};
const unused = async () => { throw Error('Unexpected model request'); };
const run = (question, context, generate = unused) =>
  createConsultantHandler({load: async () => context, history: async () => []})
    .execute({question}, {projectId, generate});

test('an explicit request prepares an editable draft using the exact verified current project row', async () => {
  const {result, effects} = await run('הכן ניתוח מחיר לפירוק מדרכה בכביש 74', context);
  assert.match(result.priceDraft, /כביש 74/u);
  assert.match(result.priceDraft, /32\.5.*27\.35.*888\.88/u);
  assert.match(result.priceDraft, /מע״מ.*לא/u);
  assert.ok(result.sourceIds.includes('S1'));
  assert.equal(consultantDisplay(result).priceDraft, result.priceDraft);
  assert.deepEqual(effects, []);
});

test('a missing project rate does not pick an unrelated historical proposal', async () => {
  const {result} = await run('הכן ניתוח מחיר לפירוק מדרכה בכביש 74', {
    ...context, boqRows: [], sources: [], estimates: [estimate],
  });
  assert.match(result.priceDraft, /תעריף.*לא/u);
  assert.doesNotMatch(result.priceDraft, /17,?640|גדר/u);
});

test('a specific earlier proposal seeds the draft only for the requested work and road', async () => {
  const fragment = {targetId:'fragment:table:0:row:1',proofHash:'b'.repeat(64)};
  const proposalSource = {...source,fragment};
  const proposal = {
    ...estimate, title:"15. דרישת תשלום מס' 15 - פירוק כוורת כביש 2.pdf",
    rows:[{itemCode:'51.01.1110',description:'פירוק כוורת',quantity:1080,unit:'m2',unitPrice:15.7,lineTotal:15192.58}],
    subtotal:15192.58,sources:[proposalSource],
  };
  const proposalContext = {...context,boqRows:[],sources:[proposalSource],estimates:[proposal]};
  for(const [question,hasRate] of [
    ["הכן ניתוח מחיר לפירוק כוורת בכביש 2 על בסיס דרישת תשלום מס' 15",true],
    ["הכן ניתוח מחיר לפירוק כוורת בכביש 74 על בסיס דרישת תשלום מס' 15",false],
    ["הכן ניתוח מחיר לפירוק מדרכה בכביש 2 על בסיס דרישת תשלום מס' 15",false],
    ["הכן ניתוח מחיר לפירוק כוורת בכביש 2 על בסיס דרישת תשלום מס' 2",false],
  ]) {
    const {result} = await run(question,proposalContext);
    assert.equal(/15,192\.58/u.test(result.priceDraft), hasRate);
  }
});

test('an unbound row or competing bases do not supply a draft price', async () => {
  for (const boqRows of [[{...row, binding: {status: 'UNVERIFIED'}}], [row,{...row,unitPrice: 92}]]) {
    const {result} = await run('הכן ניתוח מחיר לפירוק מדרכה בכביש 74', {...context,boqRows});
    assert.doesNotMatch(result.priceDraft,/27\.35|888\.88|92/u);
  }
});

test('a verified row from an earlier topic cannot set the price for another site or work', async () => {
  for (const question of ['הכן ניתוח מחיר לפירוק מדרכה בכביש 2','הכן ניתוח מחיר להתקנת מדרכה בכביש 74']) {
    const {result} = await run(question, context);
    assert.doesNotMatch(result.priceDraft,/27\.35|888\.88/u);
    assert.deepEqual(result.sourceIds, []);
  }
});

test('a request to compare the contractor proposal with the inspection amount is not a contract question', () => {
  assert.equal(asksForPricingAuthority('Compare the contractor price proposal and the inspector-approved amount for request 15'), false);
  assert.equal(asksForPricingAuthority('What does the contract say about the price under clause 28.1?'), true);
});

test('a numbered pricing question takes the contract route without appending the fence estimate', async () => {
  const question = 'מה קובע החוזה לפי סעיפים 28.1 ו-28.2 לגבי תוספת רווח קבלני של 12% בפירוק?';
  const clause = {...source, quote: '28.1 הנחה של 20%. לניתוח מחיר נפרד רווח עד 6%. 28.2 מנהל הפרויקט רשאי לקבוע מחיר אחר.\nתקרת הרווח מ–\t%\t6.', title: 'הסכם'};
  const {result} = await run(question, {...context,sources:[clause],pricingClauseSourceIds:['S1'],boqRows:[],estimates:[estimate]}, async ({text}) => {
    assert.match(text, /Keep the price-list order/u);
    return JSON.stringify({body:'סעיף 28.2 מאפשר למנהל הפרויקט לקבוע מחיר אחר. [S1]\n\n«28.1 הנחה של 20%. לניתוח מחיר נפרד רווח עד 6%.» [S1]\n\nלפי סעיף 28.1 יש הנחה של 6% ורווח של 20%. [S1]',sourceIds:['S1'],unknowns:[],nextActions:[]});
  });
  assert.match(result.response,/28\.2/u);
  assert.match(result.response,/הנחה של 20%.*רווח עד 6%/u);
  assert.doesNotMatch(result.response,/הנחה של 6%|רווח של 20%/u);
  assert.match(result.response,/\[S1\] תקרת הרווח מ– 6%/u);
  assert.doesNotMatch(result.response,/17,?640|גדר/u);
  assert.equal(result.estimate,undefined);
});

test('an explicitly proposed amount uses a working letter and retains proposal wording in the saved text', async () => {
  const handler = createLetterHandler({loadContext:async () => ({...context,sources:[{...source,sourceId:'S7'}]})});
  const request = {
    purpose:'correspondence', letterType:'general', itemIds:[], recipient:'מפקח הפרויקט',
    subject:'בקשה לאישור מחיר', keyPoints:'פירוק מדרכה בכביש 74', tone:'professional', proposedAmount:'912.34',
  };
  const {result,effects} = await handler.execute(handler.validate(request), {jobId:projectId,projectId,generate:async () =>
    JSON.stringify({body:'שלום רב, נבקש לבדוק את התמחור של עבודות הפירוק. [S7]',sourceIds:['S7']})});
  assert.match(result.letter,/912\.34/u);
  assert.match(result.letter,/מוצע.*לאישור/u);
  assert.match(result.letter,/מע״מ/u);
  assert.match(result.letter,/\[S1\]/u);
  assert.doesNotMatch(result.letter,/\[S7\]/u);
  assert.equal(proposedPriceFromLetter(result.letter), '912.34');
  assert.equal(proposedPriceFromLetter(result.letter + '\n' + result.letter), '');
  const exported = letterTextDownload(request.subject,result.letter,result.sourceRefs);
  assert.match(decodeURIComponent(exported.href),/\[S1\].*כתב כמויות.*51\.01\.2244/u);
  assert.deepEqual(result.sourceRefs.map(value=>value.documentId),[documentId]);
  assert.deepEqual(effects,[]);
  for (const invalid of [{...request,proposedAmount:'4.567'},{...request,recipient:''},{...request,purpose:undefined,letterType:'official_vo'}])
    assert.throws(()=>handler.validate(invalid),{code:'AI_INPUT_INVALID'});
});
