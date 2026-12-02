import {normalizeWorkChangeUnit} from './printed-boq-rows';
import {calculateEstimateLineProduct,findEstimateColumns,readEstimateItemCode} from './verified-estimate';
import {scalarProductReferences,type XlsxNativeRow} from './xlsx-row-evidence';

const itemCode = /(?<![\d.])\d{1,3}(?:\.\d{1,4}){2,4}(?![\d.])/gu;
type Cell = XlsxNativeRow['cells'][number];

function cellsByColumn(row: XlsxNativeRow) {
    const cells = new Map<number,Cell>();
    for (const cell of row.cells) {
        const column = cell.address.replace(/\d+$/u, '');
        const index = [...column].reduce((value,letter)=>value*26 + letter.charCodeAt(0)-64,0)-1;
        cells.set(index,cell);
    }
    return cells;
}

const plain = (cell: Cell | undefined, kind: Cell['kind']) => cell?.kind === kind && !cell.formula;

export function selectXlsxBoqLine(rows: readonly XlsxNativeRow[], question: string, sourceText: string) {
    const codes = new Set(question.match(itemCode) || []);
    if (codes.size !== 1) return null;
    const [code] = codes;
    const sheets = new Map<string,{row:number;columns:NonNullable<ReturnType<typeof findEstimateColumns>>}>();
    let result = null;
    for (const row of [...rows].sort((a,b)=>a.row-b.row)) {
        const cells = cellsByColumn(row);
        const width = Math.max(...cells.keys())+1;
        const header = width <= 64 ? findEstimateColumns(Array.from({length:width},(_,i)=>{
            const cell = cells.get(i);
            return cell?.kind === 'text' && !cell.formula ? cell.value : '';
        })) : null;
        if (header) {
            sheets.set(row.sheet,{row:row.row,columns:header});
            continue;
        }
        const headerRow = sheets.get(row.sheet);
        if (!headerRow) continue;
        const {columns} = headerRow;
        if (columns.stages || columns.base !== undefined) continue;
        const entry = cells.get(columns.item);
        if (!entry || !plain(entry,'text') || readEstimateItemCode(entry.value) !== code) continue;
        if (result) return null;
        const description = cells.get(columns.description), unit = cells.get(columns.unit);
        const quantity = cells.get(columns.quantity), price = cells.get(columns.price), total = cells.get(columns.total);
        if (!description || !description.value.trim() || !plain(description,'text') || !unit || !plain(unit,'text')
            || !quantity || !plain(quantity,'number') || !price || !plain(price,'number') || total?.kind !== 'formula') return null;
        const refs = scalarProductReferences(total.value);
        if (!refs || !refs.includes(quantity.address) || !refs.includes(price.address)) return null;
        const product = calculateEstimateLineProduct(quantity.value,price.value);
        if (!product || !normalizeWorkChangeUnit(unit.value)) return null;

        // Tie the calculation's citations to the saved workbook text as well as the signed coordinates.
        const fields = Array.from({length:columns.width},(_,i)=> {
            const cell = cells.get(i), text = cell && cell.kind !== 'formula' ? cell.value : '';
            return /["\t\r\n]/u.test(text) ? '"' + text.replaceAll('"','""') + '"' : text;
        });
        const quote = fields.join('\t');
        const start = sourceText.indexOf(quote);
        const end = start + quote.length;
        if (start < 0 || start > 0 && sourceText[start-1] !== '\n'
            || end < sourceText.length && !/^[\r\n]/u.test(sourceText.slice(end,end+1))
            || sourceText.indexOf(quote,end) !== -1) return null;
        result = {...product,code,sheet:row.sheet,row:row.row,headerRow:headerRow.row,unit:unit.value,quote,start,end,
            quantityCell:quantity.address,priceCell:price.address,totalCell:total.address,
            vatBasis:columns.basis.size === 1 ? [...columns.basis][0] : null};
    }
    return result;
}

export type XlsxBoqLine = NonNullable<ReturnType<typeof selectXlsxBoqLine>>;
const money = new Intl.NumberFormat('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
const count = new Intl.NumberFormat('en-US',{maximumFractionDigits:6});

export function renderXlsxBoqLine(line: XlsxBoqLine, sourceId: string): string {
    const vat = line.vatBasis === 'EXCL' ? 'לפני מע״מ' : line.vatBasis === 'INCL' ? 'כולל מע״מ לפי הכותרת' : 'בסיס המע״מ לא אומת';
    return [
        'כתב הכמויות · סעיף ' + line.code + ' · גיליון ' + line.sheet + ', שורה ' + line.row + ' [' + sourceId + ']',
        count.format(line.quantity) + ' ' + line.unit + ' (' + line.quantityCell + ') × '
            + money.format(line.unitPrice) + ' ₪ (' + line.priceCell + ') = ' + money.format(line.total) + ' ₪',
        'הסכום חושב מנתוני השורה. בתא ' + line.totalCell + ' שמורה נוסחה ללא תוצאה מספרית. ' + vat + '.',
        'הכמות המאושרת למדידה והסכום לתשלום דורשים אישור לפי מסמכי הפרויקט.',
    ].join('\n');
}
