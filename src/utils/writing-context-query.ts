// Retrieval hints only. Transliterating an acronym never verifies its meaning,
// the applicability of a document, or the authority of an instruction.
const latin:Record<string,string>={'א':'a','ב':'b','ג':'g','ד':'d','ה':'h','ו':'v','ז':'z','ח':'h','ט':'t','י':'y','כ':'k','ך':'k','ל':'l','מ':'m','ם':'m','נ':'n','ן':'n','ס':'s','ע':'a','פ':'p','ף':'p','צ':'ts','ץ':'ts','ק':'k','ר':'r','ש':'sh','ת':'t'};
export function asksForPricingAuthority(question:string):boolean {
    return /תנאי\s+(?:ה?תשלום|ה?חוזה)|(?:אישור|הוראה)\s+(?:סופי|כתוב[ה]?)|פרק\s+\d|תחולת\s+(?:ה?מחיר(?:ים|ון)?|ה?תערי[ףפ]ים?|ה?תעריף)|(?:איזה|בחירת)\s+מחירון|payment\s+terms|contract\s+conditions|(?:rate|price)\s+applicability|условия\s+(?:оплаты|договора)|применимост[ьи]\s+расцен/u.test(question.toLowerCase());
}

export function asksForXlsxAmounts(question:string):boolean {
    return /(?:מחיר|תחשיב|תמחור|סכו[םמ]|עלות|מע[״'"]?מ|תשלום|תערי[ףפ]|השוואה|השוו|מה ההבדל|פער|(?:price|pricing|rate|amount|total|vat|cost|difference|compare)\b|цен[аыуе]|стои?мост|сумм|ндс|разниц|сравн|расхожд)/iu.test(question);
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
