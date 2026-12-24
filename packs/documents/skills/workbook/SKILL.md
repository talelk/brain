---
name: workbook
description: "How to fill, continue or make an Excel workbook whose formulas stay alive: next month's invoice or timesheet from the last one, an estimate, a reconciliation. Read it when the result is an xlsx."
---

# A workbook

## Continue an existing one

Next month's invoice, timesheet or estimate is the last one with new values, so start from the file itself:

1. Open it with openpyxl **twice**: `load_workbook(path)` shows the formulas, `load_workbook(path, data_only=True)` the results they had. Print every filled cell of every sheet with both.
2. List what changes (number, dates, month, quantities, day rows) and what must not (identity, tax number, bank details, rates, labels, layout). Copy what must not change exactly; never complete an identity or a number from your own knowledge.
3. Change only those cells, in the copy, and save to `/out` under the name the goal asks for. A value that was a formula stays a formula. When a row is added or removed, correct every formula and merged cell that spans the rows, and copy the style of the row beside it.
4. Days: work them out with Python's `datetime`, never by heart. Say which weekdays, public holidays and leave days you left out, and where that list comes from. A holiday whose date you were not given is a question to say, not a fact.

## Make a new one

`sheet.build` from a CSV or JSON for a plain table. For a workbook with inputs and formulas, use openpyxl: inputs in their own coloured cells, one formula per derived cell, no number typed where a formula belongs, a header, number formats, widths, and a print area that fits the page width.

## Prove it

1. `sheet.calc` on the file: it works out every formula and gives the values. `"clean"` must be `true`.
2. Work the totals out again in Python from the inputs, and compare them with those values, to the last decimal.
3. Compare with the workbook you started from, cell by cell: the only differences are those you listed.
4. An amount written in words, a period in a title or a file name says the same as the cells.
5. `doc.pages` on the xlsx shows it as it prints: look at it.

What is in `/out` goes to the person: keep the script that made the workbook in `/tmp`.

Say in your result: the inputs used, the totals, what changed from the last one, and what a person must confirm before sending.
