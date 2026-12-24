---
name: house-style
description: "How a finished file looks and reads: the master and letterhead to use, the tone, what a client version may hold, and how to look at the pages before handing over. Read it before making any deck, document or workbook, and before judging one."
---

# House style

## The master and the letterhead

Look in this skill's `assets/` folder first (`/work/.workspace/skills/house-style/assets/`). When it is there, use it:

- `master.pptx` or `master.potx`: the `template` of every `deck.build` (its layouts named Cover, Section and Content are used as such);
- `letterhead.docx` or `letterhead.dotx`: the `template` of every `doc.build`;
- `notes.md`: what this workspace wants of its files. It comes before this page.

With none of them the tools give a light, plain look. Do not make up a logo or a company name.

## Words

- The reader's language, in full sentences, plain and modest. "We propose", not "we guarantee". No slogan, no superlative, no "innovative", "robust", "cutting-edge".
- Each title is the message, not the subject: "Three suppliers win half of the amount", not "Suppliers".
- Dense but clear: a page earns its place with facts the reader needs. Remove a sentence that only announces the next one.
- Say what something brings the reader before how it works.

## Facts

- Every figure, name, date and reference comes from what you were given or from something you opened in this task. What is missing is written `[TO COMPLETE: what is needed]` in the reader's language (`[À COMPLÉTER : …]`, `[يجب استكماله: …]`), never guessed.
- A sentence goes no further than its source. "Nobody", "all", "never", "always" and every promise ("your data stays with you", "no change on your side") are facts to be found there too: 3 late orders out of 20 are not "orders are late". Titles and closing sentences are where this slips in; write those last, and read each one against its source.
- The same figure is the same everywhere in the file. A total is the sum of its lines: add them up before you write it. The difference of two rates is in points, not in percent.
- An example is labelled as an example.

## What a client version never holds

Internal notes, comments, margins, hesitations, remarks to the team, "draft" versions told as a story ("compared with the previous version"), the names of other clients unless they are given as references. Only marks to complete may remain. Prices and person-days stand only on the cost page; dates only on the planning page.

## Look at it

Run `doc.pages` on the file. Correct every problem it names and run it again until it says `"clean": true`. Then open the pictures one by one with your `read` tool and look at each as the reader will:

- can everything be read without zooming, and is nothing cut, crammed or lost in an empty page?
- does a diagram say what goes where and in what order, with a label on each part?
- do the title and what is under it say the same thing?

A page you have not looked at is not finished, and pictures older than your last change show another file: draw and look again after it.
