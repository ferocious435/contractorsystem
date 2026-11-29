const catalogRow = /^\d+\t[^\t]+\t\d+(?:\.\d+){2,}[ \t]*$/u;
const splitRange = /^-(\d+) +\/ +(\d+-\d+) +([^\t]+)$/u;
const rangeContinuation = /^(\d+) +(ס["״]מ(?: +[^\t]+)?)[ \t]*$/u;
const rangeCell = /^([\p{Script=Hebrew} "׳״'-]+) +(\d+-\d+)[ \t]*$/u;
const quantityCells = /^[^\t]+\t\d+(?:\.\d+)?\t/u;

/** Join a wrapped RTL dimension only if the row's other cells repeat both complete ranges. */
export function formatPdfReadingForDisplay(text: string): string {
    const lines = text.split(/(\r?\n)/u);
    for (let row = 0; row + 10 < lines.length; row += 2) {
        if (!catalogRow.test(lines[row])) continue;
        const first = splitRange.exec(lines[row + 2]);
        const second = rangeContinuation.exec(lines[row + 4]);
        if (!first || !second) continue;

        let end = row + 6;
        while (end < lines.length && lines[end].trim() && !lines[end].includes('\t')) end += 2;
        if (end < row + 10 || end >= lines.length || !quantityCells.test(lines[end])) continue;

        const firstCell = rangeCell.exec(lines[end - 4]);
        const secondCell = rangeCell.exec(lines[end - 2]);
        const secondRange = `${first[1]}-${second[1]}`;
        if (!firstCell || !secondCell || firstCell[1] !== secondCell[1]
            || firstCell[2] !== first[2] || secondCell[2] !== secondRange) continue;

        lines[row + 2] = `${first[3]} ${first[2]} / ${secondRange} ${second[2]}`;
        lines[row + 3] = '';
        lines[row + 4] = '';
    }
    return lines.join('');
}
