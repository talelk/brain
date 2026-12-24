---
name: client-document
description: "How to make a Word document to send (an offer, a report, a note, a specification) with doc.build, with real diagrams and tables. Read it when the result is a document."
---

# A document to send

1. **Outline.** Write the headings first. The reader finds in the first page what is proposed or found, and what is asked of them. Then the detail, in the order the reader needs or the order they imposed.
2. **Text.** Write `/out/document.md`: one `#` title, `##` and `###` headings without numbers typed by hand, short paragraphs, a table where things have several properties, a list where they are of one kind.
   - Scope is said by part: what is included, what is not, what the reader must provide.
   - A long table keeps short cells; put the explanation in the text.
3. **Diagrams and plans.** A diagram that helps is worth a page; draw it with `deck.build`: a JSON with `"bare": true` and one `diagram` or `plan` slide (its form is in the tool's description), then `doc.pages` on that file with `"trim": true`, `"dpi": 200` and a `folder` such as `figures/architecture`. Place the picture on a line of its own: `![Data flow, from the sources to the reports](/out/figures/architecture/page-01.png)`. Never write a mermaid block.
4. **Charts.** `chart.make` from a CSV of the figures, placed the same way.
5. **Build.** `doc.build` with `source` `/out/document.md`, `format` `docx`, the `name` the goal asks for, `"toc": true` beyond five pages, and the letterhead of `house-style` when there is one.
6. **Look and correct.** `doc.pages` on the docx, then every page, as `house-style` says. Correct the Markdown and build again; never edit the docx by hand.
