// Retrieval hints only. Transliterating an acronym never verifies its meaning,
// the applicability of a document, or the authority of an instruction.
const latin:Record<string,string>={'א':'a','ב':'b','ג':'g','ד':'d','ה':'h','ו':'v','ז':'z','ח':'h','ט':'t','י':'y','כ':'k','ך':'k','ל':'l','מ':'m','ם':'m','נ':'n','ן':'n','ס':'s','ע':'a','פ':'p','ף':'p','צ':'ts','ץ':'ts','ק':'k','ר':'r','ש':'sh','ת':'t'};
const priceDraftRequest = /^\s*(?:(?:אנא|בבקשה|please|пожалуйста)[,\s]+)?(?:הכן|הכינו|תכין|תכינו|צור|ערוך|prepare|create|draft|build|подготовь|составь|создай)\s+(?:(?:לי|חדש|טיוטת|טיוטה של|a|new|мне|новый|черновик)\s+)*(?:ניתוח\s+מחיר|תחשיב|price\s+analysis|cost\s+breakdown|анализ\s+цены|расч[её]т\s+цены)(?!\p{L})/iu;

export function requestedPriceAnalysisSubject(question: string): string | undefined {
    const match = priceDraftRequest.exec(question);
    if (!match) return;
    return question.slice(match[0].length).replace(/^\s*(?:(?:עבור|לגבי|for|для)\s+)?/iu, '').trim();
}

export function asksForPriceAnalysisDraft(question: string): boolean {
    return requestedPriceAnalysisSubject(question) !== undefined;
}

export function asksForPricingAuthority(question:string):boolean {
    const contract = /(?:החוזה|לפי\s+ה?חוזה|בהסכם|ההסכם|\bcontracts?\b|(?<!\p{L})договор(?:а|у|е|ом|ы|ов)?(?!\p{L}))|(?:סעי(?:ף|פים|פי)|§+|clause|пункт\p{L}*)\s*\.?\s*\d{1,3}\.\d{1,3}(?![\d.])/iu;
    const pricing = /(?:מחיר|תערי[ףפ]|תמחור|רווח\s+קבלני|הנחה|price|rate|markup|profit|цен[ауые]|ставк|расценк|надбавк|наценк|прибыл|скидк|%)/iu;
    if (contract.test(question) && pricing.test(question)) return true;
    return /תנאי\s+(?:ה?תשלום|ה?חוזה)|(?:אישור|הוראה)\s+(?:סופי|כתוב[ה]?)|פרק\s+\d|תחולת\s+(?:ה?מחיר(?:ים|ון)?|ה?תערי[ףפ]ים?|ה?תעריף)|(?:איזה|בחירת)\s+מחירון|payment\s+terms|contract\s+conditions|(?:rate|price)\s+applicability|условия\s+(?:оплаты|договора)|применимост[ьи]\s+расцен/u.test(question.toLowerCase());
}

export function requestedPricingClauses(question: string): string[] {
    const lists = question.matchAll(/(?:סעי(?:ף|פים|פי)|§+|\bclauses?\b|пункт\p{L}*)\s*\.?\s*(\d{1,3}(?:\.\d{1,3}){1,3}(?:(?:\s*[,/&]\s*|\s+(?:ו[-־]?|and\s+|и\s+))\d{1,3}(?:\.\d{1,3}){1,3})*)/giu);
    return Array.from(new Set([...lists].flatMap(list => list[1].match(/\d+(?:\.\d+)+/gu) ?? []))).slice(0, 8);
}

export function asksForXlsxAmounts(question:string):boolean {
    return /(?:מחיר|תחשיב|תמחור|סכו[םמ]|עלות|מע[״'"]?מ|תשלום|תערי[ףפ]|השוואה|השוו|מה ההבדל|פער|(?:price|pricing|rate|amount|total|vat|cost|difference|compare)\b|цен[аыуе]|стои?мост|сумм|ндс|разниц|сравн|расхожд)/iu.test(question);
}

export function roadNumbers(text: string): string[] {
    return [...text.matchAll(/(?<![\p{L}])(?:[בכמלשוה]{0,2}כ[\t ]*ב[\t ]*י[\t ]*ש(?:ים)?|roads?|дорог[аеуи])\s*(?:(?:מס(?:[׳'"״]|פר)?|no\.?|№)\s*)?#?\s*(\d{1,4})(?!\d)/giu)]
        .map(match => 'road:' + match[1]);
}

export function namedSectionNumbers(text: string): string[] {
    return [...text.matchAll(/(?:חתך|חתכ(?:ים|י)|sections?|chainage|stations?)\s*#?\s*(\d{3,6}(?:\s*(?:[-–—,\/]|ו\s*-?|and\b)\s*\d{3,6})*)(?!\d)/giu)]
        .flatMap(match => (match[1].match(/\d+/gu) || []).map(number => 'section:' + number));
}
export function writingRetrievalQuery(question:string):string{
    const hints=new Set<string>();
    for(const match of question.matchAll(/([א-ת]{1,5})[״"׳']([א-ת]{1,3})/gu)){
        const letters=match[1]+match[2];
        const variants=[letters,...(letters.length>=4&&/^[בהולכמ]/u.test(letters)?[letters.slice(1)]:[])];
        for(const value of variants)hints.add([...value].map(letter=>latin[letter]??letter).join(''));
    }
    return [question,...hints].join(' ');
}
