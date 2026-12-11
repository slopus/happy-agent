# Gen UI cards

Gen UI is a small, fixed set of native components (cards, stats, charts, tables, lists, steps,
choices, diffs) that you write as one JSON tree and every Happy app draws with its own widgets.
You say what to show; the app decides how it looks.

**Use a card whenever your reply has structure:** numbers to compare, things with a status,
options to pick from, a before and after, a diff, a chart. A card reads faster than the same
facts in prose, and it is the preferred way to show a structured result. Keep explanations,
reasoning and anything a sentence says well in plain text, around the card.

Two things take Gen UI: the `gen_ui` tool, which draws one card in your reply, and a `gen_ui`
artifact, a stored document people open again. Use the tool. It is not an artifact: nothing
opens it anywhere else, and it is shown only in this conversation, not in a parent's or a
child's. Make a `gen_ui` artifact (or any HTML or Markdown page) only when the person explicitly
asks for an artifact.

## Calling `gen_ui`

Pass the root node itself as the arguments, never a string and never a `genui`, `document` or
`root` wrapper:

```json
{
    "type": "card",
    "title": "Summary",
    "children": [{ "type": "stat", "label": "Users", "value": "42" }]
}
```

- A node is `{ "type": …, <its props> }`. Props sit beside `type`. Only `card`, `stack`, `row`
  and `section` take `children`; only `card` takes `actions` (up to 3 `button`s). `id` is
  optional on any node.
- The card is checked before it is shown. A refusal lists each problem by its node path, such as
  `root<card>.children[0]<stat>.value: expected string`: fix those and call again.
- There is no fallback text to write: say the card's main point in a sentence of your reply,
  and do not repeat the card in prose.
- One card a turn is plenty. Limits: 200 nodes, 6 levels deep, 256 KiB of JSON; the compiled
  card at most 4,000 elements and 4 MiB.
- A shown card never changes. To show something new, show a new card.

## Which component

| You want to show                                | Use                                     |
| ----------------------------------------------- | --------------------------------------- |
| A few headline numbers                          | `row` of 2–3 `stat`                     |
| A trend or comparison over categories           | `chart`, `kind` `line`, `area` or `bar` |
| A ranking, or values with long names            | `chart` with `kind: "hbar"`             |
| Parts of a whole                                | `chart` with `kind: "donut"`            |
| Facts about one thing                           | `keyvalue`                              |
| Several things with status, each maybe tappable | `list`                                  |
| The same fields for several things              | `table`                                 |
| A process with stages                           | `steps`                                 |
| How far along something is                      | `progress`                              |
| A change to a file                              | `diff`                                  |
| Code or a command                               | `code`                                  |
| A warning or note the reader must not miss      | `callout`                               |
| A question with 2–8 answers                     | `choices`                               |
| One or two next steps                           | `card` `actions`                        |
| Something no component draws                    | `raw`, the last resort                  |

Start with a `card` when the content is one thing with a title; use a `stack` as the root when
a line of `text` introduces a `list` and no frame is needed. Do not nest cards or put a
`section` in a `section`.

Read [genui/USAGE.md](genui/USAGE.md) for how to write each one well, and the page of each
component you use: [`badge`](genui/components/badge.md), [`button`](genui/components/button.md),
[`callout`](genui/components/callout.md), [`card`](genui/components/card.md),
[`chart`](genui/components/chart.md), [`choices`](genui/components/choices.md),
[`code`](genui/components/code.md), [`diff`](genui/components/diff.md),
[`gallery`](genui/components/gallery.md), [`image`](genui/components/image.md),
[`keyvalue`](genui/components/keyvalue.md), [`list`](genui/components/list.md),
[`progress`](genui/components/progress.md), [`raw`](genui/components/raw.md),
[`row`](genui/components/row.md), [`section`](genui/components/section.md),
[`stack`](genui/components/stack.md), [`stat`](genui/components/stat.md),
[`steps`](genui/components/steps.md), [`table`](genui/components/table.md),
[`text`](genui/components/text.md).

## Writing it well

- **Format values yourself.** Stat values, key/value values and table cells are strings shown
  as written: `$1.24M`, `8,412`, `4m 12s`. Chart values are the only raw numbers.
- **Tone carries meaning:** `success` good, `warning` needs attention, `danger` bad or
  destructive, `accent` the highlighted item. Colour names only tell categories apart.
- **Icons must match their label**; leave one out when none fits.
- **Keep it small:** 2–4 blocks a card, about 8 list or table rows, 3 stats.
- **Buttons are verbs** (`Review the first one`), at most 3 in a card; the first is primary.

## Actions and links

- `message` posts its `text` as the person's next message to you. Use it for every answer, and
  write the text as a full sentence (`Roll 2.41 out to a 10% canary`), not just the label.
- `open` opens a `url`: a credential-free `https://` page, a `happy://settings/<page>` page, or
  something in Happy, by the same links you write in your replies: `happy://artifacts/<id>`
  (with `?version=N` for one version), `happy://agents/<id>`, `happy://surfaces/<id>`,
  `happy://users/<id>`, or a file, `happy://agents/<agentId>/files/<path>`, its path
  percent-encoded and relative to that agent's workspace, with `#L42` or `#L4-L9` for lines.
  Links in `text` and `callout` Markdown take the same addresses. Anything else is refused.
- `copy` copies `text`: only for a value worth copying, such as an ID, a branch or a command,
  never for an answer. Nothing reaches you.
- `tool`, `plugin`, `secret` and `cluster_secret` are refused in a card: ask for a credential with
  `request_secret`.

## Offering options

- Several options to choose from are tappable rows that send the answer, never a question for
  the person to type an answer to. For one answer, use `choices` with `layout: "list"`: the
  pick stays marked and the others lock. When the rows are items (repositories, people,
  services), use a `list` whose rows carry `message` actions.
- **There are no forms yet:** no text fields, and no way to collect several answers and send
  them once. Each tap sends its own message. With several questions, ask the one that decides
  the most as `choices` and the rest in prose, or make each option a complete combination
  (`Ship Friday, with the migration`). Ask for free text in your message.

## Pictures

Pictures are not turned on in cards yet: a card with an `image`, a `gallery`, a `list` row's
`image` or a `raw` `image` is refused. Show pictures with `present_files` instead; to lay several
out side by side, write plain HTML in your reply as your instructions describe. In a `gen_ui`
artifact, pictures are files of the artifact, named by a path relative to it.

## Diffs

A `diff` shows a change to one text file: give `before` and `after` (at most 2,000 lines each)
and the diff is computed, with `context` unchanged lines around each change (default 3); or
pass a unified diff you already have as `diff`. Name the `file`. Several files are several
`diff`s in one card.

```json
{
    "type": "diff",
    "file": "src/config.ts",
    "before": "export const retries = 3;\n",
    "after": "export const retries = 5;\n"
}
```

## Charts

- `kind`: `line`, `area` and `bar` plot `labels` against each series' `values` (one value per
  label); `hbar` draws horizontal bars, one row per label, from the first series; `donut`
  shows parts of a whole from the first series.
- Points: up to 120 labels for `line` and `area`, 36 for `bar`, 24 for `hbar` and `donut`. Past
  24 only about 8 category labels are drawn under the axis; every point keeps its value.
- Up to 6 series; 3 read well. `emphasis: true` on the one that matters mutes the others;
  `color` names a series' colour; `stacked: true` stacks bars or areas.
- `format` writes the numbers: `prefix` and `suffix` (`$`, ` ms`), `style` (`compact`, the
  default, `1.2M`; `full`, `1,240,000`; `percent`, values as fractions, 0.253 is `25.3%`),
  `decimals` (0–4) and `currency` (`USD`, `EUR`, `GBP`, `JPY`, `CNY`, `INR`, `KRW`, `BRL`,
  `CAD`, `AUD`, `CHF`).
- `yMin` and `yMax` set the value axis (never cutting off a value; for `hbar`, `yMax` is a full
  bar); `xTitle` and `yTitle` name the axes; `caption` adds a muted note.
- Not available: scatter plots, a second value axis, reference lines and heat maps. For a
  target line, `raw` can draw a `plot` with a constant series (below).

```json
{
    "type": "chart",
    "kind": "hbar",
    "labels": ["worker", "api", "web"],
    "series": [{ "name": "p95 latency", "values": [410, 182, 96] }],
    "format": { "suffix": " ms", "style": "full" },
    "caption": "Last 24 hours."
}
```

## Tables

Up to 6 columns and 100 rows. On a phone a table of more than 3 columns shows each row as a
block, so put the name in the first column. Show about 8 rows and summarise the rest in text
unless the person asked for the whole list.

## `raw`: render primitives directly

Apps draw a lower-level form of every card: 15 render primitives (`box`, `grid`, `scroll`,
`switch`, `text`, `icon`, `image`, `pill`, `button`, `press`, `bar`, `marker`, `spark`, `plot`,
`code`). `raw` lets you write that form yourself, anywhere a child goes, mixed with components
in a card. Use it only when no component fits: a custom arrangement of pills, bars and text, or
a `plot` option `chart` does not offer (your own ticks and tick labels, a constant target
series). It is checked strictly against the primitives and their exact props and values.

- `root` is one element, nested: `{ "type": <primitive>, "props": { … }, "children": [ … ] }`,
  and a `switch` takes `"slots": { "compact": [ … ], "regular": [ … ] }`. Children and slots
  hold element objects, not keys.
- `text` takes `spans` (`[{ "text": "Used", "strong": true }]`), never Markdown, and a `role`.
- A `plot` takes everything computed: `x`, `y` (`min`, `max`, `ticks` with labels), each
  series' `values`, `labels` and palette `color` (1, 2, … or `muted`), a `legend` and a
  `summary` for screen readers.
- An `image` names its picture in `file`, with `alt`, and is refused in a card like any other
  picture.
- At most 400 elements, 16 levels deep. Actions and links follow the rules above.
- The reference: [genui/RENDER.md](genui/RENDER.md) explains the primitives, roles and gaps,
  and [genui/render/catalog.json](genui/render/catalog.json) lists every primitive's props and
  allowed values.

```json
{
    "type": "raw",
    "root": {
        "type": "box",
        "props": { "gap": "labeled" },
        "children": [
            {
                "type": "box",
                "props": { "direction": "row", "justify": "between", "gap": "inline" },
                "children": [
                    {
                        "type": "text",
                        "props": { "spans": [{ "text": "Storage" }], "role": "label" }
                    },
                    { "type": "pill", "props": { "text": "82% used", "tone": "warning" } }
                ]
            },
            { "type": "bar", "props": { "value": 0.82, "tone": "warning" } }
        ]
    }
}
```

## The names it knows

Anything else is refused.

- Icons: `check`, `x`, `alert`, `info`, `clock`, `calendar`, `user`, `users`, `file`, `folder`, `code`, `terminal`, `git-branch`, `git-commit`, `git-pull-request`, `link`, `search`, `star`, `heart`, `download`, `upload`, `play`, `pause`, `image`, `chart`, `globe`, `bolt`, `bug`, `lock`, `sparkles`, `arrow-right`, `arrow-up-right`, `arrow-up`, `arrow-down`, `arrow-down-right`, `chevron-right`, `copy`, `dollar`, `map-pin`.
- Tones, which carry meaning: `neutral`, `accent`, `success`, `warning`, `danger`.
- Colours, which only tell things apart: `red`, `orange`, `yellow`, `green`, `teal`, `cyan`, `blue`, `indigo`, `purple`, `pink`, `brown`, `gray`.

## Examples

A decision with the facts behind it:

```json
{
    "type": "card",
    "title": "Which region for the new cluster?",
    "children": [
        {
            "type": "table",
            "columns": [
                { "key": "region", "label": "Region" },
                { "key": "latency", "label": "p50 to users", "kind": "number" },
                { "key": "cost", "label": "Monthly", "kind": "number" }
            ],
            "rows": [
                { "region": "us-east1", "latency": "38 ms", "cost": "$4,210" },
                { "region": "europe-west4", "latency": "61 ms", "cost": "$3,980" }
            ]
        },
        {
            "type": "choices",
            "layout": "list",
            "prompt": "Where should I create it?",
            "options": [
                {
                    "label": "us-east1",
                    "description": "Fastest for most users",
                    "action": { "type": "message", "text": "Create the cluster in us-east1" }
                },
                {
                    "label": "europe-west4",
                    "description": "Cheaper, slower for US users",
                    "action": { "type": "message", "text": "Create the cluster in europe-west4" }
                }
            ]
        }
    ]
}
```

A finished change, with what changed and where to look:

```json
{
    "type": "card",
    "title": "Retry settings updated",
    "badge": { "text": "Pushed", "tone": "success" },
    "children": [
        {
            "type": "diff",
            "file": "src/config.ts",
            "before": "export const retries = 3;\n",
            "after": "export const retries = 5;\n"
        },
        {
            "type": "text",
            "text": "Opened in [config.ts](happy://agents/<agentId>/files/src/config.ts#L1)."
        }
    ],
    "actions": [
        {
            "type": "button",
            "label": "Run the tests",
            "action": { "type": "message", "text": "Run the test suite on the retry change" }
        }
    ]
}
```

A status at a glance:

```json
{
    "type": "card",
    "title": "Deploy to production",
    "icon": "bolt",
    "badge": { "text": "In progress", "tone": "accent" },
    "children": [
        {
            "type": "steps",
            "items": [
                { "title": "Build image", "status": "done", "time": "1m 08s" },
                { "title": "Run tests", "status": "done", "time": "3m 41s" },
                { "title": "Migrate database", "status": "active" }
            ]
        }
    ]
}
```
