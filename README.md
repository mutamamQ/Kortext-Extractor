# Kortext Extractor

Browser console scripts for saving a personal backup of a book you have access to in the Kortext web reader, as an EPUB or a PDF.

## Files

- `kortext-extract.js` - captures the book and exports it as an `.epub`
- `kortext-extract-pdf.js` - add-on that exports a PDF instead (needs `kortext-extract.js` loaded first)
- `kortext-extract-alt.js` - standalone alternative EPUB exporter: never turns pages, downloads chapters more slowly, and stops if Kortext keeps rate-limiting

## EPUB

1. Open https://read.na1.kortext.com and sign in.
2. Open DevTools (F12) and go to the Console tab.
3. Paste the contents of `kortext-extract.js` and press Enter. This works on either page:
   - **Library:** paste, then click the book to open it. Opening a book doesn't reload the page, so the script keeps running and picks up the reader's login headers as the book loads.
   - **An open book:** paste and wait a few seconds. If the script hasn't seen the login headers yet, it clicks next page once itself to get them.
4. No page turning needed in either case.
Don't flip pages quickly while reading: Kortext blocks the book for a minute ("speedingticket") if you page too fast.
5. Run:

   ```js
   await __ktxExport()
   ```

   It fetches the whole book (about 15s for a 2000-file textbook) and downloads `<title>.epub` to your Downloads folder.

## PDF

1. Do steps 1-3 above.
2. Paste the contents of `kortext-extract-pdf.js` and press Enter.
3. Run:

   ```js
   await __ktxExportPdf()
   ```

4. When the print dialog opens, set the destination to "Save as PDF".

## Alternative script

1. Open the book, open the Console, paste `kortext-extract-alt.js` and press Enter.
2. Run `await __ktxAltExport()`. When it says "turn ONE page", turn one page; it continues by itself. (`kortext-extract.js` doesn't need this step.)
3. If Kortext rate-limits you, go slower: `await __ktxAltExport({ chapterConcurrency: 2, chapterDelayMs: 500 })`.

`__ktxAltStatus()` shows what it has seen; `__ktxAltUninstall()` removes it.

## Other commands

| Command | What it does |
| --- | --- |
| `__ktxStatus()` | shows what has been captured so far |
| `__ktxStartWalk()` | turns pages automatically (slow, one every 4s; not needed for export) |
| `__ktxWalk = false` | stops the page turning |

## Notes

- The script no longer turns pages by itself. Fast paging got the book blocked by Kortext's rate limit. If the export hits the limit, it waits out the penalty and carries on.
- Don't reload the page after pasting. A reload clears the script and you'll have to paste it again.
- If the book is a single PDF on Kortext's side, `__ktxExport()` downloads that PDF directly.
- If the print dialog doesn't appear, the assembled book is still available: open `__ktxPdfDocUrl` in a new tab and print from there.

