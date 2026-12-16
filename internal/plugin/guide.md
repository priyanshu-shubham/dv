# Writing a dv plugin

A plugin is a page dv shows: on the hub's top bar next to Folders, or in a
folder's Plugins mode, or both. It keeps its own data in a store, can run
agent sessions through its actions, and, if the user lets it, can start
sessions, file tickets and open pull requests for review in their folders.

A plugin is a folder in dv's plugins directory (`GET /api/plugins` gives
`dir`, usually `~/.config/dv/plugins/`). The folder's name is the plugin's id:
lowercase letters, digits and dashes.

```
~/.config/dv/plugins/triage/
  plugin.json     what it is, what it asks for, its actions and settings
  index.html      its page (the "entry")
  icon.svg        optional: a 16x16 outline mark, drawn in dv's text colour
  scripts/        optional: programs its agents and command actions run
  ...             anything else the page loads, by relative path
```

Two examples, worth reading whole, ship with dv's source in `docs/plugins/`:
`triage` (an inbox with drafted replies, delegation and PR reviews) and
`repo-quiz` (questions on a repository, then a graded analysis with charts
and follow-up questions to the agent that graded it).

dv reads the folder each time the list is shown, so there is no install
step. The user turns a plugin on in Settings → Plugins. That is where they
grant what it asks for, give it its settings, and choose where it shows. They
also pick where its actions run and in what permission mode (one choice for
all of them), and how often each scheduled action runs.

Where actions run is a folder of the user's, or, on the hub, the plugin's own
folder. dv keeps that one for work that needs no repository, such as reading
mail, and serves it at `/~<id>/` without listing it among the user's
folders.

## plugin.json

```json
{
  "name": "Triage",
  "description": "Mail, chats, tickets and PRs, with a reply drafted for each",
  "version": "0.1.0",
  "entry": "index.html",
  "icon": "icon.svg",
  "places": ["hub", "folder"],
  "permissions": ["sessions", "tickets", "review"],
  "settings": [
    { "key": "jira", "label": "Jira project", "type": "text", "note": "Its key, as ABC" },
    { "key": "work", "label": "Main repository", "type": "folder" },
    { "key": "tone", "label": "Reply tone", "type": "select", "options": ["brief", "warm"], "default": "brief" },
    { "key": "skipBots", "label": "Skip bots", "type": "toggle", "default": true }
  ],
  "actions": [
    {
      "id": "fetch",
      "name": "Fetch inbox",
      "every": 30,
      "prompt": "Go through my unread mail, Slack mentions, Jira tickets in {{settings.jira}} and PRs waiting on my review. For each, write an item ...",
      "model": "",
      "effort": "",
      "mode": "",
      "temporary": true,
      "close": true
    },
    { "id": "send", "name": "Send reply", "model": "<a fast model's id>", "prompt": "Send this reply as written, then mark the item sent:\n\n{{input}}" },
    { "id": "sync", "name": "Sync Jira", "every": 10, "command": "python3 \"$DV_PLUGIN_DIR/scripts/jira.py\" sync" },
    { "id": "review", "name": "Post PR review", "input": true, "command": "python3 \"$DV_PLUGIN_DIR/scripts/review.py\"" }
  ],
  "scripts": [
    { "run": "scripts/jira.py search <jql>", "does": "Prints the matching tickets as JSON" }
  ]
}
```

- `places`: where it shows. `hub` puts it on the hub's top bar. `folder`
  puts it in each folder's Plugins mode. The default is both, and the user
  can change it in Settings.
- `permissions`: any of `sessions` (start, list, message and open sessions in
  the user's folders), `tickets` (file and list tickets on a folder's board),
  and `review` (open a pull request for review). The store, notices, links,
  settings and its own actions need no permission.
- `settings[].type`: `text` (the default), `textarea`, `number`, `toggle`,
  `select` (with `options`) or `folder` (one of dv's folders, as a path).
- `actions`: prompts run in a new Claude Code session. `{{input}}` is replaced
  by what the page passes, as JSON; without it, the input is added at the end.
  `{{settings.KEY}}` is replaced by a setting's value. `every` is the default
  interval in minutes. An action runs on its own only once the user has
  picked where the plugin runs, and they can change the interval or set it to
  "When asked". The user can also run one at once with Run now in Settings,
  and the page can run one whenever it wants with `dv.actions.run`. So give
  the page a Refresh button rather than relying on the schedule.
  `mode` may only be `default` or `plan`; the user picks another in Settings.
- An action the page runs on something of its own, such as an item to send,
  is an `input` action. One whose prompt has `{{input}}` is one already; set
  `"input": true` on a command. It never runs on a schedule, nor from
  Settings.
- Every run of a prompt action is a new session, which takes a while to
  start. For a quick one, such as sending a drafted reply, name a fast model
  in `model` (an id from `GET /api/agent/sessions`), or make it a command
  when a script can do it.
- An action with a `command` instead of a `prompt` runs that shell command,
  with no agent: quick and cheap, for what a script can do on its own. Its
  output shows in dv as a command action's does. It runs with `DV_PLUGIN`
  (the id), `DV_PLUGIN_DIR` (the plugin's folder) and `DV_PLUGIN_FILES` (its
  files folder, below) set, and writes the store with `dv api` as an agent
  does. It starts in the folder the plugin runs in, and `dv api` reaches
  dv from any directory it moves to, as `DV_ROOT` and `PATH` point at the
  dv that ran it. A prompt action's session gets the same. The page's input
  comes as JSON on its stdin, and in
  `DV_PLUGIN_INPUT` when under 64 KB. Each run of an `input` command is one
  of its own, so a second item doesn't wait on the first. The user sees
  every command when turning the plugin on.
- `scripts`: programs in the plugin's folder that its agents may run, each
  with how to run it from that folder and what it does. dv lists them, with
  the folder's full path, in every action's prompt.

dv starts every action's prompt with a line telling the agent which plugin
it is working for, where the plugin's store and files folder are, and its
scripts. The prompt itself should say what to put in the store: which
collection, which key, which fields.

## The page

The page runs in a sandboxed frame with an origin of its own. It cannot reach
dv's API directly, and it cannot see dv's page. Everything goes through
`dv.js`, which sends each call to the dv page hosting the plugin. That page
checks the call against what the plugin was granted and makes it.

```html
<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <link rel="stylesheet" href="/plugin-kit/dv.css" />
    <script src="/plugin-kit/dv.js"></script>
    <link rel="stylesheet" href="style.css" />
  </head>
  <body>
    <div id="app"></div>
    <script src="app.js"></script>
  </body>
</html>
```

Load scripts as plain `<script src>`, not `type="module"` and not by
`fetch()`. Behind dv's key, a sandboxed page's module and fetch requests go
without the key and are refused. Keep data in the store, not in files next to
the page. Links with `target="_blank"` open normally.

### dv.js

Every call returns a promise and throws an `Error` with dv's reason when
something fails.

```js
await dv.ready;              // resolves with dv.context once dv has answered
dv.context                   // { plugin: {id, name, version}, place: "hub"|"folder",
                             //   folder: {slug, name, path, ...}|null, hub, granted, settings, look }

// The store: collections of JSON documents by key.
const inbox = dv.data("inbox");
await inbox.list({ where: { status: "open" }, order: "received", desc: true, limit: 100 })
                             // [{ key, value, updated }], updated in Unix ms
await inbox.get(key)         // the value, or null
await inbox.put(key, value)  // replaces it
await inbox.patch(key, { status: "done", note: null })  // JSON merge patch: null removes a field
await inbox.delete(key)
await inbox.clear()
await inbox.write(items, { merge: true, replace: false })  // [{ key, value }] in one go
dv.on("change", () => render())  // any write to the store, by the page or an agent

dv.settings.get()            // the user's settings, defaults filled in
dv.settings.set(key, value)
dv.on("settings", (s) => ...)

await dv.folders()           // [{ slug, name, path, place, worktreeOf, task }]

// Its own actions, in the folder given, else where the user has the plugin
// run (Settings), else the folder whose page it is.
await dv.actions.run("fetch")                                 // { session, folder }, or { command: true, folder }
await dv.actions.run("send", { input: item, open: false })

// "sessions"
await dv.sessions.start({ folder, prompt, title, model, effort, mode, temporary, open, newTab })
await dv.sessions.list({ folder })                            // { sessions: [{id, title, busy}], models }
await dv.sessions.send({ folder, session, text })
await dv.sessions.reply({ folder, session, wait: 60 })        // { busy, reply }
await dv.sessions.open({ folder, session, newTab })

// "tickets"
await dv.tickets.file({ folder, title, request, labels, priority })  // { id, folder }
await dv.tickets.list({ folder })
await dv.tickets.open({ folder, id, newTab })

// "review": a pull request in dv's Diff, to read and comment on. On the hub
// it gets a worktree of its own (or the one it is checked out in); with
// space: "here", or in a lone dv, it opens in the repository's folder as
// GitHub has it. open: false sets it up without going there.
await dv.review.pr({ folder, pr: 123, space: "worktree", open: true, newTab })  // { folder, pr }

dv.notify("3 new to triage", "Ana: the deploy is failing")  // a notice as dv's own: on its pages, and on to
                                       // the phone, desktop, Telegram or Google Chat; it opens this plugin
dv.toast("Saved")                      // a word on this page alone
dv.open("https://...")                 // a link in a new tab
dv.copy(text)
await dv.markdown(text)                // HTML for an element with class dv-markdown, rendered and
                                       // cleaned as dv does; a picture by relative path is one of the plugin's files
```

### Charts, pictures and pages an agent makes

- **Charts.** Load `/plugin-kit/chart.js` after `dv.css` and draw with
  `dvChart.bar(el, {data: [{label, value, tone}], title, unit, max})`,
  `dvChart.column` and `dvChart.line` (`{labels, series: [{name, values,
  tone}]}` or `{data}`), `dvChart.donut(el, {data, center})` and
  `dvChart.meter(el, {value, max, label})`. They are SVG in dv's colours and
  follow the theme. `tone` is `accent`, `good`, `warn`, `bad`, `merged` or
  `muted`; leave it out for the series colours in turn. `dvChart.from(el,
  spec)` draws a spec with its `type`, so an agent can write the charts into
  the store as JSON and the page draws whatever it wrote. Any other chart
  library works too, loaded from the plugin's folder.
- **Pictures and files.** An agent puts what it makes (a PNG, an SVG, a whole
  HTML page) in the plugin's files folder (`files` in `GET /api/plugins`,
  `DV_PLUGIN_FILES` for a command). The page loads them as
  `/plugin-files/<id>/<name>`. Markdown from `dv.markdown` shows
  `![what](name.png)` from there.
- **Interactive analysis.** The page is yours: filters, tabs and drill-downs
  over the data in the store need nothing from dv. An agent can also write a
  whole interactive page into the files folder for the plugin to show in an
  `<iframe src="/plugin-files/<id>/analysis.html">`. For a conversation,
  keep the session an action started (`dv.actions.run` returns it) and ask
  it more with `dv.sessions.send` and `dv.sessions.reply`. That needs the
  `sessions` permission.

`folder` is a folder's slug, path, name or place, as `dv.folders()` lists
them. It can be left out on a folder's page, where it means that folder.
`model` is a model id from `dv.sessions.list().models`. That list includes
other families than Claude when the user has them set up (Codex, Gemini,
OpenAI, their own providers). `mode` is `default` or `plan`.

### Looking like dv

`dv.css` gives the page dv's look and keeps it in step with the user's theme,
fonts, corners and density, live. Use its tokens and classes rather than
colours and sizes of your own.

**Tokens** (CSS variables). Grounds: `--bg` (the page), `--bg-panel`
(sidebars, card heads), `--bg-bar` (top bars), `--bg-shell` (dialogs). Fills:
`--bg-hover`, `--bg-active`, `--bg-input`. Text: `--fg`, `--fg-2`, `--fg-3`
(`--fg-4` never for text). Lines: `--border-soft`, `--border`,
`--border-strong`. Accent: `--accent` for marks and links (never a surface),
`--accent-fill` with `--accent-fg` for the one primary button,
`--accent-soft`. Status: `--add`, `--del`, `--mod`, `--merged`. Type:
`--font-ui`, `--font-mono`, `--fs-tag` `--fs-xs` `--fs-sm` `--fs-md` (body)
`--fs-lg` `--fs-xl`. Shape: `--r-sm` `--r-md` `--r-lg` `--r-xl` `--r-pill`.
Sizes: `--ctl-h` (24px controls), `--ctl-h-sm`, `--row-h`, `--bar-h`.

**Classes**

| Class | What it is in dv |
|---|---|
| `dv-bar` | a top bar: 36px, a shade up |
| `dv-split` > `dv-sidebar` + `dv-main` | a list beside what the picked item shows (`--dv-side-w` sets the width) |
| `dv-page` | a centred column of reading width |
| `dv-item` (`.on`) > `dv-title`, `dv-sub` | an item in a sidebar list, as a session: a filled rounded card, tinted when open |
| `dv-card` > `dv-card-head` (> `dv-title`) + `dv-card-body` | a ringed card, as a file in the diff |
| `dv-list` > `dv-row` (`.on`) > `dv-why` | rows in a menu or palette |
| `dv-label` | the small all-caps section heading dv uses everywhere |
| `dv-btn` (`.primary`, `.on`, `.sm`, `.chip`, `.danger`) | dv's one button recipe: a ghost that fills on hover |
| `dv-link` | a button that reads as a link |
| `dv-seg` > `button.on` | a segmented switch |
| `dv-tag` (`.add`, `.del`, `.mod`, `.accent`, `.merged`) | a small tag |
| `dv-badge` | a one-letter status glyph |
| `dv-count` | a count beside a name |
| `dv-field` > `input`/`select`/`textarea` + `dv-note` | a labelled field |
| `dv-empty`, `dv-error` | what shows when there is nothing, or it failed |
| `dv-spinner` | at work |
| `dv-backdrop` > `dv-modal` > `dv-modal-head`, `dv-modal-body`, `dv-modal-foot` | a dialog |
| `dv-muted`, `dv-dim`, `dv-small`, `dv-mono`, `dv-prose`, `dv-stack`, `dv-row-flex`, `dv-spacer` | text and layout helpers |

Inputs, selects, textareas, `kbd`, `code`, `pre`, links and scrollbars are
styled with no class.

dv's design rules, which the user holds dv to:

- Neutral greys, dark by default. Regions are told apart by a few shades,
  with lines kept for the few edges a shade can't draw.
- Light padding and rounded cards. A rounded thing takes a ring
  (`--border-soft`), never a coloured side rail.
- Calm over loud. A selected row is a fill, not a coloured ring. Colour goes
  only to what needs attention. Hide zero counts. Done things are muted.
- No duplicated labels: no heading that repeats the mode's name, no count of
  what is plainly listed.
- Headings are `dv-label`: small, all caps, letter-spaced.
- Icons are outlined, rounded, 14 to 16px, in the text's colour.
- One primary button per view at most. Everything else is a ghost `dv-btn`.

## The store from an agent

An action's agent, or any agent in a dv session, reads and writes the store
with `dv api`. Keys can hold any characters, but in a path some must be
percent-encoded: `/` as `%2F`, `#` as `%23`, `?` as `%3F`, `%` as `%25`
and a space as `%20`. So `github:owner/repo#12` is
`.../data/inbox/github:owner%2Frepo%2312`. Unencoded, a `#` cuts the key
short, and a `/` makes a path dv refuses. A key in a JSON body (a bulk
write's `items`) is written as is. The page's `dv.data` encodes keys itself.

```sh
dv api GET  /api/plugins/triage/data/inbox
dv api GET '/api/plugins/triage/data/inbox?where={"status":"open"}&order=received&desc=1'
dv api PUT  /api/plugins/triage/data/inbox/gmail:18c2 '{"source":"gmail","title":"...","draft":"..."}'
dv api PATCH /api/plugins/triage/data/inbox/gmail:18c2 '{"status":"sent"}'
dv api POST /api/plugins/triage/data/inbox - <<'EOF'
{"merge": true, "items": [{"key": "jira:ABC-12", "value": {"title": "...", "status": "open"}}]}
EOF
dv api DELETE /api/plugins/triage/data/inbox/gmail:18c2
```

To bring a collection in line with its source, write every item with
`"merge": true`. Fields the page set, such as a dismissal or an edited draft,
are kept, and the source's own fields are updated. Add `"replace": true` to
also drop the items the source no longer has.

To tell the user something, such as that a fetch found new things, an agent
or script posts a notice: `dv api POST /api/plugins/<id>/notify '{"title":
"3 new to triage", "body": "Markdown"}'`. It reaches them wherever dv's
notices do, and opening it shows the plugin.

An agent can hand part of its work to another model, of any family dv
lists. It starts a session with `POST /api/actions/run` (`{"name", "prompt",
"session": "", "model"}`, the models from `GET /api/agent/sessions`), then
reads the answer with `GET /api/agent/sessions/{id}/reply?wait=280`.
`dv api -C <folder>` does the same in another folder.

## Checking a plugin

- Settings → Plugins lists it, or says why it couldn't be loaded.
- Opening `/plugins/<id>/index.html` directly shows the page, sandboxed as in
  its frame, but without dv on the other end: `dv.ready` never resolves.
- Each call's error is dv's reason, such as a permission not granted, a
  folder that isn't dv's, or a bad collection name. Show it with `dv-error`
  rather than swallowing it.
