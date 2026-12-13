// Core AI tests with no browser or network dependencies.
// Run: node --test tests/ai-core.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  parseToolArguments,
  normalizeSearchResults,
  citationsForPages,
  executeToolCall,
  executeTool,
} from '../src/ai/tools.js'
import { formatToc, buildSystemPrompt } from '../src/ai/prompt.js'
import { findStreamBoundary } from '../src/ai/stream-markdown.js'

test('parseToolArguments accepts objects and rejects malformed JSON', () => {
  assert.deepEqual(parseToolArguments({ query: 'x' }), { query: 'x' })
  assert.deepEqual(parseToolArguments('{"query":"x"}'), { query: 'x' })
  assert.deepEqual(parseToolArguments('{bad'), {})
  assert.deepEqual(parseToolArguments(''), {})
  assert.deepEqual(parseToolArguments(null), {})
})

test('normalizeSearchResults prefers 1-based pageNumber and clips excerpt', () => {
  const results = normalizeSearchResults([
    { page: 0, pageNumber: 14, excerpt: 'hit' },
    { page: 2, pageNumber: 18, text: 'zero-based page with explicit number' },
    { page: 0, pageNumber: 1, excerpt: 'explicit page wins' },
    { page: 0 },
    { pageNumber: 0 },
    null,
  ])
  assert.equal(results.length, 3)
  assert.deepEqual(results.map(r => r.page), [14, 18, 1])
  assert.equal(results[0].excerpt, 'hit')
})

test('citationsForPages deduplicates, sorts, and keeps excerpts', () => {
  const cites = citationsForPages([18, 14, 18, 0, 'x'], {
    14: 'first passage',
  })
  assert.deepEqual(cites, [
    { page: 14, excerpt: 'first passage' },
    { page: 18 },
  ])
})

test('search_book reports a missing provider only through tool errors', async () => {
  const out = await executeTool('search_book', { query: 'reach' }, {})
  assert.match(out.result.error, /does not implement searchText/)
  assert.deepEqual(out.citations, [])
})

test('read_page uses the provider and emits one citation', async () => {
  const provider = {
    getAiContext: async () => ({ pageCount: 20 }),
    getPageText: async (page, options) => `page ${page} / ${options.maxChars}`,
  }
  const out = await executeToolCall(
    { function: { name: 'read_page', arguments: '{"page":3,"maxChars":5}' } },
    provider,
  )
  assert.equal(out.result.page, 3)
  assert.equal(out.result.text, 'page 3 / 5')
  assert.deepEqual(out.citations, [{ page: 3 }])
})

test('read_page rejects pages beyond the provider page count', async () => {
  const provider = {
    getAiContext: async () => ({ pageCount: 2 }),
    getPageText: async () => 'never',
  }
  const out = await executeTool('read_page', { page: 3 }, provider)
  assert.match(out.result.error, /out of range/)
})

test('formatToc adapts to sections and pages', () => {
  assert.match(formatToc([{ label: 'Reach', page: 18 }], 10, 'section'), /§ 18/)
  assert.match(formatToc([{ label: 'Reach', page: 18 }], 10, 'page'), /p\. 18/)
})

test('findStreamBoundary advances only past complete blocks', () => {
  const text = 'A paragraph\n\nTail'
  assert.equal(findStreamBoundary(text).boundary, text.indexOf('Tail'))
  const fence = findStreamBoundary('Intro\n\n```js\nconst x = 1\n```\n\nTail')
  assert.equal(fence.open, false)
  assert.ok(fence.boundary > 'Intro\n\n'.length)
  const open = findStreamBoundary('Intro\n\n```mermaid\nflowchart LR')
  assert.equal(open.open, true)
  const math = findStreamBoundary('$$\nx + y\n$$\nTail')
  assert.equal(math.open, false)
})

test('buildSystemPrompt uses section wording and asks for Markdown, math, Mermaid', () => {
  const prompt = buildSystemPrompt({
    title: 'Book',
    author: 'Author',
    pageUnit: 'section',
    pageCount: 30,
    currentPage: 14,
    toc: [{ label: 'Reach', page: 14 }],
    currentPageText: 'Hard to vary.',
  })
  assert.match(prompt, /Sections: 30/)
  assert.match(prompt, /§ 14/)
  assert.match(prompt, /Mermaid/)
  assert.match(prompt, /\$\.\.\.\$|inline \$|LaTeX/i)
})
