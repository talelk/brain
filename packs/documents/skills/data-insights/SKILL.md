---
name: data-insights
description: "How to analyse a file of data and report what matters, with every figure proven by a script that is run again. Read it when the goal gives data and asks what it says."
---

# From data to insights

Three files carry the work, and Brain runs them again: `/out/analysis.py` reads the data and writes `/out/figures.json`; `/out/report.md` says only figures that are in it.

## 1. Know the data

Copy the data unchanged to `/out/data/` and read it from there. With pandas print: rows, columns, types, missing values, duplicates, the range of each number and date, the number of distinct names. The same name written in several ways is one name: say which you joined. What is wrong or doubtful in the data is part of the result.

## 2. Look for what matters

Ask what the reader could decide differently. For each question, work it out before you write a word:

- **Who** has the most, and how much of the whole do the first three and the first ten hold?
- **With whom**: which pairs come back again and again, who depends on one other?
- **When**: how does it move by month or year, where does it break?
- **How much**: the typical value and the extreme ones; what does the total become without the largest?
- **What is odd**: values repeated, too round, split just under a threshold, a single candidate, a name that appears once with a large amount?

Look inside as well as at the whole: work out each measure for each name by month, and compare every name with its own usual level. What one buyer does each December disappears in the total of all.

Compare periods of the same length only. The first and the last may be incomplete: say so, and leave them out of a comparison. A rise or a fall is what the whole series does, not the distance between its two ends.

"Nothing unusual", "stable" and "no peak" are findings too. Say them only of what the script looked at that way, and name it.

Keep the five to eight findings that would change something. A list of totals is not an insight.

## 3. The script

`/out/analysis.py` runs alone with `python3 /out/analysis.py`, reads only `/out/data/`, uses pandas, and writes `/out/figures.json`: a JSON object where every figure the report will say has a clear name, rounded as the report says it (shares in percent: `"share_top3_pct": 62.4`), and every table of the report is a list of objects. It has no network and prints nothing needed. Charts are drawn by `chart.make` from CSV files the script writes in `/out/data/`.

## 4. The report

`/out/report.md`: first the answer in five lines, then one section per finding (the title is the finding; the figures; a chart or a table; what it means; what to do), then the full tables, then the data's limits and how it was read. A redistribution keeps the same total. A cause that the data does not show is written as a possible one, and so is what "should" have been: the data says what happened, not what was allowed.

The title of a chart is a sentence of the report that `figures.prove` cannot read. Give each of its numbers a name in `/out/figures.json`, and compare them before you draw it.

## 5. Prove it

Run `figures.prove` with no input. It runs the script again and looks for each number of the report among the figures. `unproven` names a number the script did not give: add it to the script, or correct the report. `changed` names a figure that did not come from the script. Repeat until `"clean": true`. Then build the document (`client-document` has the way) from that same `report.md`, and build it again after every later change: a document older than its report is not finished. Do not keep it for the end, when little of your allowance may be left.
