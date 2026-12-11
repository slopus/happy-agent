# How to write Gen UI

Use Gen UI when structure helps the reader: numbers to compare, a set of
options to pick from, a list of things with status, a chart, pictures, steps
in progress. Use plain text for explanations and anything a sentence says
well. Do not wrap prose in a card.

## Directly in a chat

Call `gen_ui` with the root node directly, for example
`{ "type": "stat", "label": "Revenue", "value": "$1.24M" }`, to show a native view
directly in your response. Do not add a `document`, `genui`, or `root` wrapper or serialize
the arguments as a string. This creates no artifact or catalog item.
It is visible only in the conversation that called the tool and stays with that message.
This is how to show structure in a conversation. Make a `gen_ui` artifact with `create_artifact`
only when the person explicitly asks for an artifact. [../GENUI.md](../GENUI.md) is the guide to
these cards.

Direct chat views currently support no pictures, a `raw` `image` included: use `present_files`
for those. Their actions are only `message`, `open`, and `copy`; links and `open` targets must be
absolute HTTPS URLs without credentials, `happy://settings/...` pages, or Happy links such as
`happy://artifacts/<id>` or `happy://agents/<id>/files/<path>#L4-L9`, never with whitespace,
control characters, or backslashes. `message` goes to the current conversation. Secret forms and plugin actions belong to artifacts, not direct views.
The tool reports invalid documents instead of creating a partial view. Keep the authoring
document (the tool adds `{ "genui": 1, "root": ... }` internally) within 256 KiB of compact
UTF-8 JSON, 200 nodes, and six levels; large tables can also exceed the compiled
limit of 4,000 elements or 4 MiB. Include the main takeaway in your final reply without
repeating the whole view.

## The shape

A document is one tree of nodes. Artifacts use the whole document below; `gen_ui` takes only
the node under `root`.

```json
{
  "genui": 1,
  "fallback": "Deploy of v2.41.0 is running: build and tests passed, database migration in progress.",
  "root": {
    "type": "card",
    "title": "Deploy to production",
    "icon": "bolt",
    "badge": { "text": "In progress", "tone": "accent" },
    "children": [
      { "type": "steps", "items": [
        { "title": "Build image", "status": "done", "time": "1m 08s" },
        { "title": "Run tests", "status": "done", "time": "3m 41s" },
        { "title": "Migrate database", "status": "active" } ] }
    ],
    "actions": [
      { "type": "button", "label": "Pause rollout", "action": { "type": "message", "text": "Pause the rollout" } }
    ]
  }
}
```

Rules that make a document valid:

1. `genui` is `1`. `root` is a node. Every node has a `type`.
2. Props sit directly on the node, beside `type`. Children are nested inline in `children`.
3. Only `card`, `stack`, `row` and `section` have `children`. Only `card` has `actions`, and it holds up to 3 buttons.
4. Use only the props listed for the component. There are no style props.
5. `id` is optional. Add one (`"id": "steps"`) only to a node you expect to update or refer to later.

For artifacts, always write `fallback`: one or two sentences that carry the same
information, for clients that cannot draw the UI. Direct `gen_ui` calls have no document-level
`fallback` argument; give the main takeaway in your normal reply.

## Picking a component

| You want to show | Use |
|---|---|
| A few headline numbers | `row` of 2–3 `stat` |
| A trend or comparison over categories | `chart` (`line`, `area`, `bar`) |
| A ranking, or values with long names | `chart` with `kind: "hbar"` |
| Parts of a whole | `chart` with `kind: "donut"` |
| Facts about one thing | `keyvalue` |
| Several things with status, each maybe tappable | `list` |
| The same fields for several things | `table` |
| A process with stages | `steps` |
| How far along something is | `progress` |
| Pictures to look at | `gallery` with `layout: "grid"` |
| Options with pictures to choose between | `gallery` with `layout: "carousel"` |
| One picture | `image` |
| A question with 2–8 answers | `choices` |
| One or two next steps | `card` `actions` |
| A warning or note the reader must not miss | `callout` |
| Code or a command | `code` |
| A change to a file | `diff` |
| Something no component draws | `raw` (render primitives; see `components/raw.md`) |

Start with a `card` when the content is one thing with a title. Use a `stack`
as the root when a sentence of `text` introduces a `gallery` or `list` and no
frame is needed.

## Writing it well

- **Format values yourself.** `stat.value`, `keyvalue` values and table cells are strings shown exactly as written: write `$1.24M`, `8,412`, `4m 12s`. Round them. Chart `values` are the only raw numbers; give their unit with `format` (`{ "prefix": "$" }`, `{ "suffix": " ms" }`, `{ "style": "percent" }` for fractions, `{ "style": "full", "currency": "EUR" }`).
- **Say what a change compares to.** Give `stat.delta` a `deltaLabel` such as `vs Q2`.
- **Tone carries meaning, not decoration.** `success` = good, `warning` = needs attention, `danger` = bad or destructive, `accent` = the highlighted item. Leave it out otherwise. When a falling number is good news, set `tone: "success"` with `trend: "down"`.
- **Colour names tell categories apart.** Use `red`, `blue`, `teal` and the other colour names for labels, tags, chart series and calendar-style grouping, where the colour only has to differ. Never use `red` or `green` to mean bad or good: use `danger` or `success`. The exact hue is not guaranteed.
- **Icons must match their label.** If no icon fits, leave it out. Use only names from the catalog.
- **Keep it small.** One idea per card: 2–4 blocks. Three stats, not six. Up to about 8 list rows or table rows; summarise the rest in text. A phone shows roughly one screen.
- **Tables are for comparing.** With more than 3 columns a phone shows each row as a block, so put the name in the first column. For one item's facts use `keyvalue`.
- **Charts need few, round series.** Up to 3 series reads well. Use `emphasis: true` on the one series that matters when the others are context. Labels are short (`Apr`, `Q3`, `api`). A line or area takes up to 120 points (a bar 36): past 24 only a few category labels are drawn. `yMin`/`yMax` set the axis and `xTitle`/`yTitle` name it.
- **Buttons are verbs.** `Review the first one`, not `OK`. At most 3 in a card; the first is the primary. Mark a destructive one with `tone: "danger"`.
- **Actions.** `message` posts its text as the person's next message, so use it for every answer; write it as a full instruction (`Roll 2.41 out to a 10% canary`), not just the label. `open` goes to an HTTPS page, a `happy://settings/...` page or a Happy link (in an artifact, also a path its host knows how to open). `copy` is only for a value worth copying, such as an ID or a command, never for an answer: nothing reaches the agent. `plugin` opens a plugin's page so the person can install it. `tool` is reserved: no host runs it yet, so do not use it.
- **Ask for a credential with `secret`.** Never ask for a key, token or password in text, and never put a value in a document. Give a `secret` button the name, description and variables you need; the person types the values, may change the rest, and you get a message when it is saved. The variables are attached to you from then on. On Happy Cloud the action is `cluster_secret`.
- **Several options are taps, not a question to type.** When the person has several options to choose from, offer them as rows that send the answer: one `choices` node (`layout: "list"`, the default) for one answer, where the pick stays marked and the others lock; `list` rows with `message` actions when the rows are items rather than one question. A plain yes or no about something overall does not need this: `chips` or plain text are fine. Rows that only inform are not a choice and carry no action; the person asks if they want more. Use `chips` only for short labels; they show no description. Do not add a button that repeats an option.
- **A view shown in chat never changes.** For progress or the next question, show a new one. There are no text fields or forms (a `secret` button aside): when only typed text will do, such as a folder path, ask in plain text.
- **Images always have `alt`.** Describe what is in the picture.
- **Show a change as a `diff`.** Give `before` and `after` and the diff is computed, or pass a unified `diff` you already have. Name the `file`.
- **`raw` is the last resort.** It takes render primitives exactly as `render/catalog.json` defines them, with every scale and colour worked out by you. Use a component whenever one fits.
- **No Markdown blocks.** `text` takes inline Markdown only. Use `section` for a heading, `list` for bullets, `code` for code.
- **Do not nest cards**, and do not put a `section` inside a `section`.

## Common mistakes

| Mistake | Fix |
|---|---|
| A `props` wrapper around the properties | Put props directly on the node |
| `children` on a component that is not a container | Remove them; use the component's own `items` or `options` |
| A hex or CSS colour, `padding`, `width`, `align` and similar | Remove; choose a `tone`, a colour name or a different component |
| A number where a string is required (`"value": 8412`) | Format it: `"value": "8,412"` |
| `chart.series[].values` shorter than `labels` | One value per label |
| An icon name not in the catalog | Pick one from the list or drop it |
| A `button` with no `action` | Every button and option needs an action |
| No `fallback` | Add one |

Full props and behaviour for each component are in `components/<type>.md`;
the exact schema is `genui.schema.json`.
