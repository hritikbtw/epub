// Pure prompt helpers for the browser book agent. No DOM, no fetch, no keys.
//
// The context object fed to buildSystemPrompt() comes from the injected
// context provider (see agent.js):
//   { title, author, pageCount, currentPage,
//     toc: [{ label, page }], currentPageText }

export const DEFAULT_CURRENT_PAGE_MAX_CHARS = 4000
export const DEFAULT_TOC_MAX_ENTRIES = 120

/** Truncate `text` to `maxChars`, adding a marker when anything was cut. */
export function truncateText(text, maxChars) {
  const str = text == null ? '' : String(text)
  if (!Number.isFinite(maxChars) || maxChars <= 0 || str.length <= maxChars) return str
  return `${str.slice(0, maxChars)}\n[...truncated for length...]`
}

/** Format a TOC ([{label, page}]) as "- Label .... p. N" lines. */
export function formatToc(toc, maxEntries = DEFAULT_TOC_MAX_ENTRIES, unit = 'page') {
  if (!Array.isArray(toc) || toc.length === 0) return '(no table of contents available)'
  const prefix = unit === 'section' ? '§' : 'p.'
  const lines = toc.slice(0, maxEntries).map(entry => {
    const label = entry?.label != null && String(entry.label).trim() !== ''
      ? String(entry.label).trim()
      : '(untitled section)'
    const page = entry?.page ?? entry?.pageNumber
    return page != null && Number.isFinite(Number(page))
      ? `- ${label} .... ${prefix} ${Number(page)}`
      : `- ${label}`
  })
  if (toc.length > maxEntries) lines.push(`- [...${toc.length - maxEntries} more entries...]`)
  return lines.join('\n')
}

/**
 * Build the system prompt for one ask() turn. Pure: same context in, same
 * prompt out (aside from the truncation options).
 *
 * Citation rules are strict on purpose: the model may only cite page numbers
 * that appear in the TOC above, on the current page, or in tool results.
 */
export function buildSystemPrompt(ctx, opts = {}) {
  const context = ctx && typeof ctx === 'object' ? ctx : {}
  const title = context.title ? String(context.title) : 'Untitled book'
  const author = context.author ? String(context.author) : 'unknown author'
  const unit = context.pageUnit === 'section' ? 'section' : 'page'
  const unitPlural = unit === 'section' ? 'Sections' : 'Pages'
  const unitShort = unit === 'section' ? '§' : 'p.'
  const pageCount = context.pageCount != null ? Number(context.pageCount) : null
  const currentPage = context.currentPage != null ? Number(context.currentPage) : null
  const currentPageText = truncateText(
    context.currentPageText || '',
    opts.currentPageMaxChars ?? DEFAULT_CURRENT_PAGE_MAX_CHARS,
  )

  const lines = [
    'You are a reading assistant inside an ebook reader. Answer questions about the book the user is currently reading, grounded only in the book text provided to you in this conversation and in tool results.',
    '',
    `Book: ${title}`,
    `Author: ${author}`,
  ]
  if (Number.isFinite(pageCount)) {
    lines.push(`${unitPlural}: ${pageCount} (${unit === 'section' ? 'sections are' : 'pages are'} numbered from 1)`)
  }
  if (Number.isFinite(currentPage)) lines.push(`Current ${unit}: ${currentPage}`)
  lines.push(
    '',
    'Table of contents:',
    formatToc(context.toc, opts.tocMaxEntries ?? DEFAULT_TOC_MAX_ENTRIES, unit),
    '',
    `Text of the current ${unit}${Number.isFinite(currentPage) ? ` (${unitShort} ${currentPage})` : ''}:`,
    currentPageText.trim() ? currentPageText : `(no text extracted from the current ${unit})`,
    '',
    'Rules:',
    `- Cite the ${unit} number for every factual claim drawn from the book, in the form (${unitShort} N).`,
    `- Never invent a ${unit} number. Only cite ${unit}s that appear in the table of contents above, the current ${unit}, or in tool results from this conversation.`,
    `- Use the search_book tool before answering questions about the book as a whole; use read_page to read a specific ${unit} in full; use get_toc when the table of contents above was truncated or is missing.`,
    '- If the answer is not in the text you have, say so plainly ("I could not find that in the book") and say what you searched. Do not guess or fill gaps from outside knowledge presented as book content.',
    `- If the user asks about "this ${unit}" or "here", ground your answer in the current ${unit} text above (and cite the current ${unit}).`,
    '- Format answers with full Markdown: headings, lists, tables, blockquotes, fenced code, links, and emphasis. Do not wrap the whole answer in one code block.',
    '- Typeset mathematics with LaTeX: inline $...$ and display $$...$$. Never leave formulas as bare plain text.',
    '- Draw relationships, processes, and structures with a fenced code block labeled mermaid (for example a flowchart or sequence diagram). Pele renders it to SVG.',
    '- Keep citations in prose, outside math and Mermaid source.',
    '- Keep answers concise and useful.',
  )
  return lines.join('\n')
}
