---
name: client-deck
description: "How to make a PowerPoint deck with deck.build: from the storyline to the JSON, which layout says what, and the order of work. Read it when the result is slides."
---

# A deck

## 1. The storyline

Before any slide, write the list of titles. Read alone, in order, they must tell the whole story: the situation, what it costs or risks, what is proposed, how it works, what it brings, how it is done, what is needed to start. One message a slide. Between 6 and 15 slides unless the goal says otherwise.

## 2. The JSON

Write `/out/deck.json` for `deck.build`:

```json
{"title": "Deck title", "footer": "Subject, month year", "slides": [
  {"layout": "cover", "title": "Deck title", "subtitle": "For whom, about what", "date": "December 2026"},
  {"layout": "figures", "title": "Requests wait three days, and half come back", "figures": [
    {"value": "3 days", "label": "Median wait", "detail": "From the request to the first answer"},
    {"value": "48 %", "label": "Come back", "detail": "A document was missing"}], "takeaway": "The wait comes from the missing documents."},
  {"layout": "diagram", "title": "A request goes through one queue, whatever its channel", "columns": [
    {"title": "Channels", "nodes": [{"id": "web", "label": "Web form"}, {"id": "mail", "label": "E-mail"}]},
    {"title": "Reception", "nodes": [{"id": "queue", "label": "One queue", "detail": "Sorted by due date", "strong": true}]},
    {"title": "Handling", "nodes": [{"id": "team", "label": "Case team"}]}],
   "links": [{"from": "web", "to": "queue"}, {"from": "mail", "to": "queue"}, {"from": "queue", "to": "team", "label": "by due date"}]},
  {"layout": "plan", "title": "The pilot runs in ten weeks", "periods": ["Jan", "Feb", "Mar"],
   "rows": [{"label": "Prepare", "from": 1, "to": 1, "text": "Access and data"}, {"label": "Pilot", "from": 2, "to": 3, "text": "One team"}],
   "milestones": [{"at": 3, "label": "Decision"}]}
]}
```

Which layout says what:

| To say | Layout |
|---|---|
| Two to six key numbers | `figures` |
| How amounts compare or evolve | `chart` (`barh` for long names, `line` for time; `highlight` the one the title speaks of) |
| Exact values, a list with several properties | `table` |
| How parts work together, what goes where | `diagram` |
| When things happen | `plan` |
| Before and after, two options | `compare` |
| Three to six ideas | `points`, each with a short `head` and one sentence |

Use at least three different layouts; three `points` slides in a row are a document, not a deck. Give the figures of a chart or a table exactly as the source has them.

## 3. Build, look, correct

1. `deck.build` with `source` `/out/deck.json`, the `name` the goal asks for and the master of `house-style` when there is one.
2. When it refuses, it names the slide and how many characters fit: shorten that text, keep the fact.
3. `doc.pages` on the deck, then look at every page, as `house-style` says. Correct the JSON and build again; never edit the pptx by hand.
