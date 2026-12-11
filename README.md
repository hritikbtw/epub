# Folio

A browser-based e-book reader built on [foliate-js](https://github.com/johnfactotum/foliate-js).

Live: https://hritikbtw.github.io/epub/

The Linux version of [Foliate](https://github.com/johnfactotum/foliate) uses WebKitGTK, which is unstable and breaks often. So I thought it would be cool that I could open any e-book directly in the browser I daily use.

## PDFs

PDFs use the vendored PDF.js engine and open as a continuous, single-page vertical stack, not a two-page spread. Page width is controlled from Appearance with the PDF page width setting. PDF pages are rendered at the device pixel ratio for sharp text on HiDPI displays, and off-screen page canvases are unloaded to keep long documents memory-bounded.

PDF full-text search and custom highlights are not wired into the PDF path yet.

---
All code written by gemini-4-neon.
