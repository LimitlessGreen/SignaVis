// ui/components/copy-rows.ts — rows of a table for the clipboard (tab separated, pastes into a spreadsheet)

/** One cell: no tab or line break, and no text a spreadsheet would run as a formula. */
export function cellText(s: string): string {
    const t = s.replace(/[\t\r\n]+/g, ' ');
    return /^[=+\-@]/.test(t) && !/^[+-]?[\d.,]+$/.test(t) ? `'${t}` : t;
}

export const tsv = (head: string[], rows: string[][]): string => [head, ...rows].map((r) => r.map(cellText).join('\t')).join('\n');

/** Into the clipboard while a key or click is being handled (works without the clipboard permission). */
export function copyText(text: string): boolean {
    const put = (e: ClipboardEvent) => { e.preventDefault(); e.stopImmediatePropagation(); e.clipboardData?.setData('text/plain', text); };
    document.addEventListener('copy', put, { capture: true, once: true });
    const ok = document.execCommand('copy');
    document.removeEventListener('copy', put, { capture: true });
    return ok;
}
