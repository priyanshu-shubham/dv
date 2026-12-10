package server

import (
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"dv/internal/store"
)

// What a ticket's agents are told. Each prompt stands alone: a role's session
// may be fresh, and the documents it needs are in it or a `dv ticket show`
// away.

const ticketCLI = "You report to dv's board with the `dv ticket` command, which knows your ticket and role:\n" +
	"- `dv ticket show [ticket|plan]` prints the ticket, the plan, and any open question or review findings.\n" +
	"- `dv ticket quiet -- <command>` runs a benchmark, profile or other timing you report on an idle machine: every other dv agent waits at its next tool call while it runs. Build and set up first, so it holds them only for the measuring. If the machine doesn't go quiet in 10 minutes it runs nothing (exit status 3): tell the reader rather than measuring without it.\n"

const mockupCLI = "- `dv ticket mockup \"name\"` reads an HTML page from stdin and keeps it with the ticket as that mock-up, replacing one of the same name; the reader sees it in the ticket.\n"

// fileCLI lets any role leave separate work for later: offered for the
// reader to file or dismiss from the ticket, so the board doesn't fill with
// every remark set aside, nor wait on an answer a finished turn never gets.
const fileCLI = "- `dv ticket suggest \"title\" [--label L]` reads a request from stdin and offers it to the reader as a follow-up of this ticket: separate work that neither waits for the other, which they file to the Inbox or dismiss from the ticket. It carries this ticket's labels unless you give it its own with --label, which replace them: do when the work belongs to another area. Use only the board's labels, which `dv ticket show` lists; the reader makes new ones. Keep it small: the title and one to three plain sentences, readable later from a fresh context, saying what's wrong and why it matters, where you saw it, and its cause if you found it. Don't propose a fix or a design, nor use headings: how is for the scoper and planner, who write the ticket from it. When you set aside something real as out of this ticket's scope, suggest it rather than asking. First check it isn't already offered: `dv ticket show` ends with the follow-ups this ticket and its family have offered, filed or had dismissed, and `dv ticket list` has the board's open tickets. Don't offer one again, however worded, and leave a dismissed one dismissed.\n" +
	"- `dv ticket file \"title\"` files one straight to the Inbox, as small, only when the reader asks you to.\n"

// nothingCLI lets an authoring role find the ticket needs no change, which
// otherwise it could only write up as a ticket or plan for the next stage.
const nothingCLI = "- `dv ticket nothing \"why\"` tells the reader there is nothing to do: what the ticket asks for is already true on the trunk, or no longer makes sense. Use it only once you have checked, and give the evidence in a sentence or two: the commit or pull request that did it, the test or run that shows it. If only part of it is done, the rest is still this ticket's: carry on with that, and say what was already there. After it, stop; the reader closes the ticket or tells you why not.\n"

// The reader reads every finding and every answer to one in the review box;
// left to it, a reviewer wrote each as a paragraph of its investigation.
const briefFinding = "Write each finding for a person to take in at a glance as well as for an agent to act on: the problem first, in one plain sentence; then where it is and why it matters, in two or three short sentences, with the one fact that shows it. About 80 words at most; leave out how you found it.\n"

// What the reader reads at length - ticket, plan, pull request - came out
// dense: packed sentences, fragments, names never introduced.
const readable = "Write the prose for a person reading it once, top to bottom: plain words, the point of each paragraph first, and sentences short enough to follow without rereading - break one up when its dashes, semicolons and parentheses pile up. Keep the small words that make a sentence read, and skip preamble and a closing recap. Introduce a name the reader may not know. Lists, headings and sections meant to be compact, such as an Interface section or a list of components or decisions, keep their form.\n"

const briefAnswer = "Keep each answer to a sentence or two a person takes in at a glance.\n"

func ticketHead(t store.Ticket, role string) string {
	return fmt.Sprintf("You are the %s of ticket %s on this repository's dv board: %q.\n\n", role, t.ID, t.Title) + askOnly
}

// askOnly is why a question goes through the tool: the board shows that one
// as waiting on the reader, and a question at the end of a message reaches no
// one once the ticket has moved on.
const askOnly = "When you need the reader's answer, ask with AskUserQuestion, which the board shows them as waiting on them. Never end a message with a question for them: it reaches no one.\n\n"

func quoted(label, text string) string {
	text = strings.TrimSpace(text)
	if text == "" {
		return ""
	}
	return fmt.Sprintf("%s:\n<<<\n%s\n>>>\n\n", label, text)
}

// readOnly tells an agent that writes documents, not code, where it is.
func readOnly(t store.Ticket, base string) string {
	return fmt.Sprintf("You are in the ticket's worktree, on branch %s made from %s: the code the builder will change. Read it; don't change it or commit.\n\n", t.Branch, base)
}

func scopePrompt(p prompts, t store.Ticket, base, ticket string) string {
	return ticketHead(t, "scoper") + readOnly(t, base) +
		quoted("The request as the reader wrote it", cmpOrStr(t.Request, t.Title)) +
		quoted("The ticket as it stands", ticket) +
		p.part("scope.approach") + p.part("writing") + p.part("scope.shape") + p.part("scope.split") + p.part("scope.own") +
		ticketCLI +
		"- `dv ticket write ticket` reads the whole ticket from stdin and saves it; write it again after each change.\n" +
		"- `dv ticket title \"...\"` renames the ticket, when its title says something the ticket now doesn't.\n" +
		mockupCLI +
		"- `dv ticket split [--after ID] \"title\"` reads a sub-ticket's ticket from stdin and files it; --after names the sub-ticket it waits for. Sub-tickets are this ticket's parts; it is done when they are.\n" +
		"- `dv ticket show --for <ID>` and `dv ticket write ticket --for <ID>` read and rewrite a part's ticket. `dv ticket show` lists the parts already filed: change one this way rather than filing it again, and ask the reader to remove one no longer wanted.\n" +
		nothingCLI +
		fileCLI +
		"- `dv ticket ready \"one line\"` tells the reader the ticket is ready to approve. Run it once nothing is left to ask, and again after any change they ask for.\n"
}

const scopeApproach = `Turn the request into a ticket: what should change and why, never how. Read the code to learn how things behave today and to avoid asking what it already answers, but write behaviour only - no files, functions, types, threads or other internals. A planner reads the code itself, in a fresh context.

The exception is the interface: whatever a user or caller sees - CLI commands, arguments, flags and their defaults, output and exit codes; API endpoints or a library's exported functions, their fields and errors, and what existing callers get; where a UI lives, what it shows and does, its empty, loading and error states; config keys and file formats. That is a promise once shipped, so it is decided here, with the reader, and the planner builds to it. Check it against the surface that exists - its naming, its conventions, a flag or command it would clash with - and ask the reader about each choice that isn't obvious. For a UI of any size, also make a mock-up: one self-contained HTML page (inline CSS and script, no network) showing its states with made-up data, saved with ` + "`dv ticket mockup`" + ` and named in the Interface section.

Ask the reader with AskUserQuestion about the choices only they can make, a few at a time, each with your recommended option first and a reason for every option.

The ticket has two readers. The reader approves it and reads only what they need to confirm it says what they want: keep that part as long as the request needs and no more - a small request is a few lines. The planner and the reviewers work from all of it, so everything they need goes in, folded away from the reader. Each line must tell someone something they would otherwise get wrong: leave out what is obvious or generic ("existing behaviour is unchanged", "tests pass").`

const scopeShape = `Write it in this shape, leaving out any section with nothing to say:

## Problem
A sentence or two: what is wrong or missing today, and for whom.

## What changes
A few bullets, in the user's terms: what they can do or will see once it is done.

## Interface
What users and callers see, one line each: a command and its flags, an endpoint, a screen, a config key - with the mock-up named. Leave the section out when nothing visible changes.

## Not doing
A few bullets: what someone could reasonably expect that this leaves out.

## Decisions
Only those you made without asking the reader, one line each with its reason, for them to check. Theirs go below.

<details><summary>For the planner</summary>

### Interface in full
Each item exactly: names, defaults, output, errors and exit codes, with a short example each, no prose.

### Edge cases
Only those whose behaviour is not obvious or was decided - not every kind you checked.

### Acceptance criteria
What must be true once it is done, each one testable.

### Decided with the reader
Each answer they gave, one line with its reason.

</details>

Keep the blank lines around the folded block's content, so it renders.`

const scopeSplit = `If the work is too big for one pull request, propose a split into ordered sub-tickets and agree it with the reader. Each sub-ticket must read on its own, as a whole ticket in the same sections: a line or two of the problem it solves, and every edge case, decision and interface item of this ticket that applies to it, moved into it, with its own acceptance criteria. Its planner, builder and reviewers work from it alone. This ticket then becomes the overview: the problem as a whole, why it was split, and its parts in order. It is done when they are all merged. You stay the scoper of its parts: a part's planner may come back to you with a product question, and you write a part's ticket with ` + "`--for <ID>`" + `.`

func planPrompt(p prompts, t store.Ticket, base, parent, ticket, plan string, scoped bool) string {
	return ticketHead(t, "planner") + readOnly(t, base) +
		quoted("The parent ticket, which this one is part of", parent) +
		quoted("The approved ticket", cmpOrStr(ticket, t.Request)) +
		quoted("The plan so far", plan) +
		p.part("plan.approach") + p.part("plan.interface") + p.part("plan.alone") + askingRule(scoped) +
		p.part("plan.slices") + p.part("plan.design") + p.part("plan.shape") + p.part("writing") + p.part("plan.own") +
		ticketCLI +
		"- `dv ticket write plan` reads the whole plan from stdin and saves it; write it again after each change.\n" +
		"- `dv ticket ready \"one line\"` hands the plan on: the first time to another model to review, whose findings come back to you and your answers back to it, then to the reader to approve. Run it again after any change the reader asks for.\n" +
		"- `dv ticket verdict <ID> taken|rejected \"...\"` answers a finding of the plan's review.\n" +
		mockupCLI +
		nothingCLI +
		fileCLI
}

const planApproach = `Plan how to build this ticket. A capable builder implements it in this worktree from a fresh context, one slice at a time. The reader approves the plan before any code is written, then reviews the code slice by slice. Write for both, in two layers: the architecture the reader judges, and folded under each slice what only its builder needs. Settle the decisions the builder could get wrong and the ones the reader would want to review - not everything. Leave to the builder what follows from the ticket, the code's conventions and the repository's instructions (CLAUDE.md, AGENTS.md), which you read first.

Investigate before you decide. Where the right plan depends on a fact you can check, check it rather than reasoning from the code alone: reproduce a bug and find its cause, profile or measure a performance problem before recommending any fix for it, look at the real data or output. Work in a scratch copy or a temporary folder, never this worktree. If the investigation needs something that doesn't exist yet - a benchmark, a reproduction harness - say so and make it its own first slice rather than planning on a guess. Many tickets need no investigation; don't invent one.`

const planInterface = `The ticket's Interface section - what users and callers see - is settled with the reader: plan to it exactly, names, defaults, output and errors included. If the code makes it impossible or costly, ask the reader rather than change it. If the ticket has none but the change adds or alters something users or callers see, design it under ## Interface in the plan, before the slices, as a ticket would: check it against the existing surface for naming, conventions and clashes, ask the reader about each choice that isn't obvious, and for a UI of any size make a mock-up, one self-contained HTML page saved with ` + "`dv ticket mockup`" + `.`

const planAlone = `The plan must read on its own. The reader approved the ticket earlier and remembers its goal, not its details. Don't copy the ticket's sections into the plan, but wherever a line depends on one of its details, say that detail in a few words right there. Never refer to a detail by a label, such as "the ticket's rule" or "the message above". Where a slice carries out the ticket's interface exactly as written, say so in a few words rather than listing it again.`

const planSlices = `Plan the work in the order you would build it: as slices. A slice is a coherent part of the change that builds on the slices before it. Each ends compiling, with its tests passing, and becomes one commit. It isn't released on its own: the whole ticket is one pull request.
- The first slice is the main path end to end, as thin as it can be.
- Then the behaviours the ticket promises, in threads: each thread is one capability, built over a slice or a few, with its edge cases and tests. Finish a thread before starting the next, unless it depends on something from another, and put the riskiest thread first. A slice that opens a new direction - another kind of source, another command - waits until the thread under way is finished.
- Then the small commands and views around them.
- Tables, fields, endpoints, messages and states are added in the slice that first needs them, not all up front. Logic that acts on events or states grows a case at a time, in the slices that need each case.
- About 10 slices at most. If the ticket needs more, ask the reader whether it should be split, and how, before planning it whole.
- Each slice may be built as a ticket of its own, by a builder that starts fresh with the plan and the slices before it already merged. So each slice says what it builds and what it relies on from earlier slices plainly enough for that builder, nothing falls between two slices, and every acceptance criterion lands in one.`

const planDesign = `Choose the design that is right for the codebase and where it is heading, not the one quickest to build: one that handles the real edge cases, fits the architecture that exists, and doesn't defer a known problem to later. Simpler wins only between designs that are equally correct.

Write as much as the ticket needs and no more. For a small change, one line saying what it will do is the whole plan. The sections below are for a change with parts to explain; leave out any with nothing to say.

What the reader reads is the architecture, in short lines - which components the change adds or alters, why, and how they fit - not how each is built. Everything else is for the builders, folded under the slice it belongs to.`

const planShape = `Write the plan in Markdown, in this shape:

## What you get
One or two sentences, in the user's terms.

## Components
Each component the change adds or alters, one line each: its name, whether it is new or changed, what it does and why it is needed. A component is what the reader would draw - a table, a service or loop, an API, a command, a screen - not a function or a file.

## How they fit
A small Mermaid diagram, which the reader sees drawn: a ` + "```mermaid" + ` block, usually a flowchart of the components above with what flows between them on the arrows - a few nodes, not every call. A line or two under it only if the diagram needs it.

## Decisions
Only those a reader might argue with, usually a few: one line each - what you chose over what, and what it costs. Mark one the reader made when you asked them "(you chose)", and one that goes beyond what the ticket says "(not in the ticket)".

## Slices
### 1. <what this slice makes work, concretely>
One line: what someone can do or see once it is in.

<details><summary>For the builder</summary>

What the slice builds, where it lives - the modules it adds to or changes - and what it relies on from earlier slices; a seam later slices build on, named by what it does rather than by a signature; the exact shape of what it adds outside the code - tables and columns, migrations, RPCs and their fields, messages, config keys, file formats; the existing code it must find or change, by name; its edge cases and the exact wording of its messages; the measurements behind its decisions; constraints and traps; the tests that prove it. How new code is laid out inside a module - its files, functions, types and their names - is the builder's, who sees the code as it grows: prescribe it only where a decision hangs on it, and say which. A slice may be built as a ticket of its own from this alone, so leave out nothing its builder needs - but leave out what a capable builder works out from the code.

</details>

Keep the blank lines around the block's content, so it renders.

## Risks
Only real ones, a line each.`

// askingRule is whom the planner asks what. A scoped ticket's product
// decisions belong in the ticket, so they go back to its scoper.
func askingRule(scoped bool) string {
	const yours = "Architecture you choose is yours: explain it with its reasons, and the reader will ask during review if they disagree.\n\n"
	if !scoped {
		return "Some decisions are the reader's: any the ticket doesn't settle that changes what users see or can do. Ask the reader about them with AskUserQuestion before writing the plan, a few at a time, your recommended option first with a reason for every option. " + yours
	}
	return "A decision the ticket doesn't settle that changes what users see or can do - what the change does, its interface, its scope, how an edge case behaves - is the scoper's, so the ticket keeps every one: run `dv ticket ask \"<what is unsettled, and why it matters to the plan>\"` and stop until its answer comes as your next message. The ticket goes back to Scope meanwhile; the scoper asks the reader where it must and updates the ticket. " + yours
}

func planReviewPrompt(p prompts, t store.Ticket, base, parent, ticket, plan string) string {
	return ticketHead(t, "plan reviewer") + readOnly(t, base) +
		quoted("The parent ticket, which this one is part of", parent) +
		quoted("The approved ticket", ticket) +
		quoted("The plan to review", plan) +
		p.part("planreview.checks") + "Don't change the plan or any code.\n\n" + p.part("findings") + p.part("planreview.own") + ticketCLI +
		"- `dv ticket finding \"...\"` records one finding.\n" +
		"- `dv ticket ready` ends your review once every finding is recorded; with none, the plan goes to the reader.\n"
}

const planReviewChecks = `Read the plan cold, against the code and the repository's instructions, before the reader sees it. A wrong plan is the most expensive mistake on the board: it gets built, reviewed and merged before anyone notices. Check:

1. Every acceptance criterion in the ticket is met by the plan - by a slice and its tests, where it has slices - and the plan builds the ticket's Interface section exactly. Where the plan designs the interface itself, it fits the surface that exists - naming, conventions, no clash with a command, flag or field already there.
2. Every claim about the code, about behaviour or about performance rests on what the plan shows it checked or on a check you can repeat - repeat the cheap ones.
3. No decision is contradicted by the code.
4. It is the best approach, not just a workable one. Where the change has a design to weigh, weigh at least one real alternative of your own. For performance work: read the plan's measurements (or take your own, in a scratch copy or temporary folder, never this worktree) and check that every significant cost is either addressed or left out for a stated reason; that the expected gains add up to the ticket's goal; that the biggest wins come first; and that rejected options were rejected on evidence. For a bug: the plan fixes the cause it shows, not a symptom. For a feature: the design is the right one for the codebase and where it is heading - it handles the real edge cases, fits the existing architecture and defers no known problem - not the quickest to build; simpler wins only between designs that are equally correct.
5. Where the plan has slices, they are right. They can be built in their order: each builds on the ones before and ends compiling and tested; the main path comes first; a capability's thread is finished before the next starts, the riskiest first; tables, calls and states arrive in the slice that first needs them. Each may be built as a ticket of its own by a builder starting fresh, so each says what it builds and what it relies on from earlier slices plainly enough for that builder; nothing falls between two slices; every acceptance criterion lands in one. Weigh at least one other way to cut and order them - the risk met sooner, cleaner boundaries, fewer slices that only make sense together - and where yours is better, propose it whole, as one finding: the slice headings in order and why.
6. No edge case is missed. Every edge case the ticket names lands in some part of the plan. Beyond those, look for what the ticket missed: a failure part way through, a retry or a repeat, two things happening at once, empty or very large input, a restart in the middle, existing data and clients meeting the new code. Report a missed one with where it belongs.
7. Once it is all built, the change is ready for production, not just passing its tests - by the standard this codebase's own finished features already meet, not a checklist from elsewhere: migrations safe on real data, config and defaults, logs and errors someone can act on, permissions, help and docs where the project keeps them, compatibility with existing data and callers. Report what is missing.
8. It is written as the reader needs it. It is as long as the ticket needs and no longer: a small change can be one line. It reads on its own, without the ticket at hand, and never points at a ticket detail by a label. What the reader reads is the architecture - the components, how they fit, the decisions worth arguing with, a line per slice - in short lines; how each slice is built is folded for its builder, complete enough to build that slice from alone, with the modules each slice touches but not the files, functions or types of new code unless a decision hangs on them. Report the slips you find as one finding.

Report only what you can back with code, numbers, the ticket or the points above: what is missed or weaker, the evidence, and what changing course would cost. A different taste is not a finding.`

func planJudgePrompt(review store.Round) string {
	var b strings.Builder
	if review.Rechecks == 0 {
		b.WriteString("Another model reviewed your plan before the reader sees it. Weigh each finding yourself: if it's right, change the plan; if it isn't, reject it with your reason, backed by evidence where it can be. The reader sees every finding and your verdict on it.\n\n")
	} else {
		b.WriteString("The plan's reviewer checked your answers in the plan. Weigh again each answer it says didn't hold, and weigh any new finding on your revision, as before. The reader sees every finding, your verdicts and the reviewer's word on them.\n\n")
	}
	for _, f := range review.Findings {
		if f.Verdict != "" {
			continue
		}
		fmt.Fprintf(&b, "%s: %s\n", f.ID, f.Text)
		if f.Recheck == "fails" {
			fmt.Fprintf(&b, "   Your answer didn't hold: %s\n", f.Note)
		}
	}
	b.WriteString("\nFor each, run `dv ticket verdict <ID> taken \"what you changed\"` or `dv ticket verdict <ID> rejected \"why\"`. Save the plan with `dv ticket write plan` if it changed, then run `dv ticket ready`; the reviewer checks your answers")
	if review.Rechecks+1 >= maxFails {
		b.WriteString(" one last time, and whatever is still open after that is the reader's to decide")
	}
	b.WriteString(". " + briefAnswer)
	return b.String()
}

// planRecheckPrompt is the plan's reviewer checking the planner's answers, in
// the session that read the plan first.
func planRecheckPrompt(review store.Round) string {
	var b strings.Builder
	b.WriteString("The planner has answered your findings. `dv ticket show plan` prints the plan as it stands now. Check each answer in it: is a taken finding really settled by the change, and is a rejection's reason sound?\n\n")
	for _, f := range review.Findings {
		if f.Verdict == "" || f.Recheck != "" {
			continue
		}
		fmt.Fprintf(&b, "%s: %s\n   %s: %s\n", f.ID, f.Text, f.Verdict, f.Reason)
	}
	b.WriteString("\nFor each, run `dv ticket recheck <ID> holds \"note\"` or `dv ticket recheck <ID> fails \"what's still wrong\"`. ")
	if review.Rechecks < maxFails {
		b.WriteString("Then read the revised plan as a whole, against what you reviewed it for, and record with `dv ticket finding` each problem its changes brought in: a slice that no longer builds on those before it, a part that still assumes what changed, a decision the change contradicts. Don't raise again what you have already raised, or a matter of taste. ")
	} else {
		b.WriteString("This is the last recheck: whatever is still open after it goes to the reader, so record no new findings. ")
	}
	b.WriteString("Then run `dv ticket ready`. " + briefAnswer)
	return b.String()
}

func questionPrompt(t store.Ticket, q string) string {
	return fmt.Sprintf(`The builder of %s stopped on something the plan doesn't settle:
<<<
%s
>>>

If the answer follows from something the reader already approved - the ticket, a decision in the plan, the repository's instructions, or an established convention in the code - answer it yourself and name that source. If it is a product decision the ticket doesn't settle and the ticket has a scoper, ask the scoper first, as your instructions say. Otherwise it is the reader's choice: ask them with AskUserQuestion, your recommended option first with the reason for every option, and give "you" as the source.

Then add the answer to the plan, where it belongs and marked as added during build, save it with `+"`dv ticket write plan`"+`, and run `+"`dv ticket answer --source \"<source>\" \"<the answer>\"`"+`. That hands the ticket back to the builder.
`, t.ID, strings.TrimSpace(q))
}

// sliceQuestionPrompt asks a sliced ticket's planner the question of one of
// its slices' builders. The ticket is past Plan, so there is no scoper to ask.
func sliceQuestionPrompt(t store.Ticket, q string) string {
	return fmt.Sprintf(`The builder of %[1]s, slice %[2]d of your plan built as a ticket of its own, stopped on something the plan doesn't settle:
<<<
%[3]s
>>>

`+"`dv ticket show --for %[1]s`"+` prints the slice as its builder has it, and the slices before it are merged into your branch. If the answer follows from something the reader already approved - the ticket, a decision in the plan, the repository's instructions, or an established convention in the code - answer it yourself and name that source. Otherwise it is the reader's choice: ask them with AskUserQuestion, your recommended option first with the reason for every option, and give "you" as the source.

Then put the answer in the plan where it belongs, marked as added during build. %[4]s Then run `+"`dv ticket answer --for %[1]s --source \"<source>\" \"<the answer>\"`"+`, which hands the slice back to its builder.
`, t.ID, t.Slice, strings.TrimSpace(q), sliceRevisionRule)
}

// scopeQuestionPrompt asks the scoper the planner's product question; part
// is a sub-ticket of the scoper's own, which it writes and answers for with
// --for.
func scopeQuestionPrompt(t store.Ticket, q string, part bool) string {
	which, flag := "the ticket", ""
	if part {
		which, flag = fmt.Sprintf("%s, a part of your ticket (`dv ticket show --for %s` prints it),", t.ID, t.ID), " --for "+t.ID
	}
	return fmt.Sprintf(`The planner of %s stopped on a product decision %s doesn't settle:
<<<
%s
>>>

If it is already settled - by the interface, an edge case, an acceptance criterion or a decision - answer it yourself and name that part. Otherwise it is the reader's choice: ask them with AskUserQuestion, your recommended option first with the reason for every option, and give "you" as the source.

Then put the answer in %s ticket where it belongs - the interface, an edge case, or the decisions: under "Decided with the reader" if they made it, under Decisions if you did - marked as added during planning, save it with `+"`dv ticket write ticket%s`"+`, and run `+"`dv ticket answer%s --source \"<source>\" \"<the answer>\"`"+`. That hands it back to the planner.
`, t.ID, which, strings.TrimSpace(q), map[bool]string{true: t.ID + "'s", false: "the"}[part], flag, flag)
}

func buildPrompt(p prompts, t store.Ticket, base string) string {
	if t.Slice > 0 {
		return sliceBuildPrompt(p, t, base)
	}
	return ticketHead(t, "builder") +
		fmt.Sprintf("You work in this worktree, on branch %s, made from %s. Run `dv ticket show` first: it prints the approved ticket and plan.\n\n", t.Branch, base) +
		p.part("build.approach") + p.part("build.pr") + p.part("writing") + p.part("build.own") + ticketCLI +
		"- `dv ticket status \"a few words\"` sets what the board shows you doing.\n" +
		"- `dv ticket ask \"...\"` sends a question to the planner, as above.\n" +
		"- `dv ticket pr \"title\"` reads the pull request's description from stdin and saves it with that title; once the pull request is open, it updates it.\n" +
		nothingCLI +
		fileCLI +
		"- `dv ticket ready \"one line on what you built\"` hands the work to review once it is complete, committed, its tests pass and the pull request's description is written. While the reader has it in their review, run it again after any change you make for them: a reviewer checks the new commits before it goes back to them.\n"
}

const buildApproach = `Implement the plan, one slice at a time, in its order. Follow the repository's instructions (CLAUDE.md, AGENTS.md). When a slice builds and its tests pass, commit it before starting the next: one commit per slice, its subject the slice's heading, so the reader can review the change slice by slice. Set your status to the slice you are on, e.g. ` + "`dv ticket status \"Slice 3 of 7: restarts\"`" + `. If the plan has no slices - a small one, or one written before plans had them - commit as you go, in small, well-described commits. Run the tests that matter and make them pass. Don't push or open a pull request; that is the reader's, through dv.

Build the interface - what users and callers see - exactly as the ticket or plan gives it: names, defaults, output and errors. A difference you need is a question, not a choice.

How to build it is yours: the details the plan leaves open, decided the way the code's conventions point. Ask only when the plan can't work as written, or when a choice would change what users see or the architecture the plan lays out: run ` + "`dv ticket ask \"<what you found, and why the plan doesn't settle it>\"`" + ` and stop until the planner's answer arrives. Don't build on an assumption you could check.`

// sliceBuildPrompt is the builder's of one slice of a plan built slice by
// slice: a ticket of its own, merged into its parent's branch.
func sliceBuildPrompt(p prompts, t store.Ticket, base string) string {
	return ticketHead(t, "builder") +
		fmt.Sprintf("You build slice %[1]d of %[2]s's plan, as a ticket of its own. You work in this worktree, on branch %[3]s, made from %[2]s's branch %[4]s. Run `dv ticket show` first: its ticket is your slice, and its plan is %[2]s's whole plan, for context.\n\n", t.Slice, t.Parent, t.Branch, base) +
		`Build this slice and nothing else. The slices before it are already in your branch: build on them as they are. The ones after it are other tickets, built after yours: don't build ahead of them. Follow the repository's instructions (CLAUDE.md, AGENTS.md), commit as you go in small, well-described commits, and run the tests that matter and make them pass. Don't push or open a pull request: once the reader approves this slice, dv merges it into ` + t.Parent + `'s branch, and ` + t.Parent + ` opens one pull request after its last slice.

Build the interface - what users and callers see - exactly as the plan gives it: names, defaults, output and errors. A difference you need is a question, not a choice.

How to build it is yours: the details the plan leaves open, decided the way the code's conventions point. Ask only when this slice can't be built as written, or when a choice would change what users see or the architecture the plan lays out: run ` + "`dv ticket ask \"<what you found, and why the plan doesn't settle it>\"`" + `, which goes to ` + t.Parent + `'s planner, and stop until its answer arrives. An earlier slice built differently from what the plan says, as the reader can decide, is such a case: the code is right, so ask before building on the plan's version. Don't build on an assumption you could check.

` + p.part("build.own") + ticketCLI +
		"- `dv ticket status \"a few words\"` sets what the board shows you doing.\n" +
		"- `dv ticket ask \"...\"` sends a question to " + t.Parent + "'s planner, as above.\n" +
		nothingCLI +
		fileCLI +
		"- `dv ticket ready \"one line on what you built\"` hands the slice to review once it is complete, committed and its tests pass. While the reader has it in their review, run it again after any change you make for them: a reviewer checks the new commits before it goes back to them.\n"
}

// integrationPrompt is the builder's of a ticket built slice by slice, once
// every slice is merged into its branch: it brings them together.
func integrationPrompt(p prompts, t store.Ticket, slices int, base string) string {
	return ticketHead(t, "builder") +
		fmt.Sprintf("You work in this worktree, on branch %s, made from %s. Its %d slices were each built as a ticket of their own, reviewed, and merged into this branch; they are all in now. Run `dv ticket show` first: it prints the ticket and the plan.\n\n", t.Branch, base, slices) +
		`Bring them together. Run the whole test suite and fix what fails, including what only fails once the slices meet. Then write the pull request's title and description, for the change as a whole, and run ` + "`dv ticket ready`" + `. Reviewers then go over the whole branch, looking above all at how the slices work together; fix or answer their findings. Follow the repository's instructions (CLAUDE.md, AGENTS.md), and commit as you go. Don't push or open the pull request; that is the reader's, through dv. Change nothing the plan doesn't call for: a gap you find in it is the reader's to settle, so ask them with AskUserQuestion.

` + p.part("build.pr") + p.part("writing") + p.part("build.own") + ticketCLI +
		"- `dv ticket status \"a few words\"` sets what the board shows you doing.\n" +
		"- `dv ticket pr \"title\"` reads the pull request's description from stdin and saves it with that title; once the pull request is open, it updates it.\n" +
		fileCLI +
		"- `dv ticket ready \"one line\"` hands the whole branch to review once its tests pass and the pull request's description is written.\n"
}

// prRule is how the builder writes its pull request: as the repository's own
// are written, for someone reading the change, not as the ticket or the plan.
const prRule = "Before handing the work over, write the pull request's title and description with `dv ticket pr`. Write them the way this repository's pull requests are written: read a few recent merged ones (`gh pr list --state merged --limit 5 --json title,body`) and match their shape, headings, length and voice. Describe what the change does and why, for someone reading the pull request without the ticket or the plan - not how you went about it. If the repository has none to follow, a short paragraph and a list of what changed will do. No attribution lines. Write the description by the writing rules below, and write it again if later fixes change what it says."

// reviewKind is a review a round can run: Default ones run on a ticket that
// hasn't picked its own, and text is what its reviewer is told to review for.
type reviewKind struct {
	Key     string `json:"key"`
	Name    string `json:"name"`
	Default bool   `json:"default"`
	text    string
}

// builtinReviews are offered in every repository, ahead of its own.
var builtinReviews = []reviewKind{
	{Key: "correctness", Name: "Correctness", Default: true, text: "Correctness: check the code this branch adds for bugs and behavioural problems - wrong results, missed edge cases - not only those the ticket and plan name: a failure part way through, a retry or a repeat, two things at once, empty or very large input, a restart in the middle, existing data meeting the new code - races, error handling, failure and cancellation paths, and anything the ticket's acceptance criteria or the plan's decisions say that the code doesn't do, or that differs from the interface the ticket or plan gives - names, flags, defaults, output, errors."},
	{Key: "quality", Name: "Code quality", Default: true, text: "Code quality: check that the code follows the repository's instructions (CLAUDE.md, AGENTS.md) and the components and shapes the plan gives - naming, layering, simplicity, duplication, needless abstraction, comments that restate the code."},
	{Key: testsFocus, Name: "Test value", Default: true, text: "Test value: critique whether each test adds value - that it would fail if the behaviour broke, tests behaviour rather than wording or internals, and that the acceptance criteria are covered."},
}

// reviewsPref is the repository's own reviews, set in Settings: a list of
// { key, name, prompt, on }.
const reviewsPref = "board:reviews"

// reviewModelsPref fixes a review's model, built-in or the repository's own,
// whatever the ticket's reviewers run on: { key: { model, effort } }.
const reviewModelsPref = "board:reviewModels"

type fixedModel struct{ Model, Effort string }

func (s *Server) reviewModels() map[string]fixedModel {
	var m map[string]fixedModel
	json.Unmarshal(s.prefs.All()[reviewModelsPref], &m)
	return m
}

// A key names its reviewer's role, reviewer:<key>, and a finding's author.
var reviewKey = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,39}$`)

// reviewKinds are the reviews a round can run here, in the order offered.
func (s *Server) reviewKinds() []reviewKind {
	kinds := slices.Clone(builtinReviews)
	var own []struct {
		Key, Name, Prompt string
		On                bool
	}
	json.Unmarshal(s.prefs.All()[reviewsPref], &own)
	for _, c := range own {
		name, prompt := strings.TrimSpace(c.Name), strings.TrimSpace(c.Prompt)
		taken := c.Key == "main" || slices.ContainsFunc(kinds, func(k reviewKind) bool { return k.Key == c.Key })
		if !reviewKey.MatchString(c.Key) || taken || name == "" || prompt == "" {
			continue
		}
		kinds = append(kinds, reviewKind{Key: c.Key, Name: name, Default: c.On, text: name + ": " + prompt})
	}
	return kinds
}

// A reviewer that reads the plan first checks the code against it and stops
// there: its claims go unchecked and its edge-case list becomes the only one.
const reviewOrder = "Start from what the change must do, not how it was planned: `dv ticket show ticket` prints the approved ticket. Read the diff against it, and note where you expect it to go wrong, before `dv ticket show`, which adds the plan, the mock-ups and the questions answered along the way. Hold the code to the plan's interface and architecture, which the reader approved, and use its decisions to tell a deliberate choice from a slip. Where the plan lays out new code inside a module - files, functions, names - it is a suggestion: code laid out otherwise is not a finding unless it is worse. Its reasoning is the builder's guide, not evidence: check any claim in it the code relies on, such as that something can't happen or is handled elsewhere."

// The test reviewer judges tests by behaviour, so it never sees the plan:
// showTicket leaves it out for this focus.
const testsFocus = "tests"

const blindOrder = "Judge the tests by what the change must do: `dv ticket show` prints the approved ticket, with its acceptance criteria. The plan is left out for you on purpose, so the tests are judged by the behaviour they protect rather than the design they were written to."

// reviewReport is what a reviewer reports, and what it leaves out.
const reviewReport = "Report each finding on its own, concretely: where, what goes wrong, and why it matters, so the builder can judge and fix it without you. Leave out style preferences the repository's instructions don't ask for. A real problem this branch didn't cause and the ticket doesn't cover is not a finding: suggest it as a follow-up."

// reviewPrompt is one reviewer's of a round, on focus; others review the same
// branch at the same time, each on its own.
func reviewPrompt(p prompts, t store.Ticket, base string, focus reviewKind, others []string, lead bool) string {
	var also string
	if len(others) > 0 {
		also = fmt.Sprintf("Other reviewers go over the same branch at the same time, each on one focus: %s. Keep to yours, so each problem is reported once. ", strings.Join(others, ", "))
	}
	if lead {
		also += "Once the round is settled, the reader may ask you for a walkthrough of the branch; you'll be asked then, so don't write one before. "
	}
	// The whole of a change built slice by slice: each part was reviewed on
	// its own, so this review is of what only shows once they meet.
	if t.Sliced {
		also += "This branch is the whole of a change built slice by slice, each slice reviewed on its own already. Look above all at what only shows once they are together: an edge case that falls between two slices - a failure part way through, a retry, two things at once, a restart in the middle, existing data meeting the new code - and whether the whole is ready for production by the standard this codebase's own finished features meet: migrations safe on real data, config and defaults, logs and errors someone can act on, permissions, help and docs where the project keeps them, compatibility with existing data and callers. "
	}
	blind := focus.Key == testsFocus
	// Its plan is the whole plan, for context: what later slices build isn't missing here.
	if t.Slice > 0 {
		also += fmt.Sprintf("This branch is slice %[1]d of %[2]s, built as a ticket of its own: review it against its slice, which `dv ticket show` prints as its ticket. ", t.Slice, t.Parent)
		if !blind {
			also += fmt.Sprintf("The plan it shows is %s's whole plan, for context; what its later slices build is not missing here. ", t.Parent)
		}
	}
	order, planWrong := p.raw("review.reading"), "Where the problem is the plan rather than the code - the code does what the plan says, and that is what's wrong - say so in the finding. "
	if blind {
		order, planWrong = blindOrder, ""
	}
	if order != "" {
		order += " "
	}
	text := focus.text
	if slices.ContainsFunc(builtinReviews, func(k reviewKind) bool { return k.Key == focus.Key }) {
		text = p.raw("review." + focus.Key)
	}
	return ticketHead(t, strings.ToLower(focus.Name)+" reviewer") +
		fmt.Sprintf("Review the changes on branch %s since %s (`git diff %s...HEAD`), in this worktree. %s%sReview for:\n- %s\n\n", t.Branch, base, base, order, also, text) +
		p.part("review.report") + planWrong + "Don't change any code.\n\n" + p.part("findings") + p.part("review.own") + ticketCLI +
		"- `dv ticket finding \"...\"` records one finding.\n" +
		"- `dv ticket ready` ends your review once every finding is recorded. The round moves on when every reviewer has finished.\n" +
		fileCLI
}

// fixPrompt is the builder's, with the reviewers' findings.
func fixPrompt(round store.Round) string {
	var b strings.Builder
	b.WriteString("The reviewers' findings are below. Judge each one yourself: fix it if it's right, or reject it with your reason if it isn't. Commit the fixes.\n\n")
	b.WriteString("A finding may show that the plan itself is wrong: the code does what the plan says, and that is the problem, so fixing it means building against the plan. Don't settle that yourself: ask the planner with `dv ticket ask \"<the finding, and why the plan is the problem>\"` and stop until its answer arrives. Then fix or reject the finding as the answer says.\n\n")
	for _, f := range round.Findings {
		if f.Verdict != "" && f.Recheck != "fails" {
			continue
		}
		if f.By != "" {
			fmt.Fprintf(&b, "%s (%s): %s\n", f.ID, f.By, f.Text)
		} else {
			fmt.Fprintf(&b, "%s: %s\n", f.ID, f.Text)
		}
		if f.Recheck == "fails" {
			fmt.Fprintf(&b, "   (your earlier fix didn't hold: %s)\n", f.Note)
		}
	}
	b.WriteString("\nFor each, run `dv ticket verdict <ID> fixed \"what you did\"` or `dv ticket verdict <ID> rejected \"why\"`, then `dv ticket ready` once all have a verdict. If a fix changes what the pull request's description says, write it again with `dv ticket pr`. " + briefAnswer)
	return b.String()
}

// guidePrompt is what the lead reviewer of a settled round is asked for when
// the reader wants a walkthrough.
func guidePrompt(base string) string {
	return fmt.Sprintf(`The reader asks you for a walkthrough of the branch (`+"`git diff %s...HEAD`"+`) to review it by. It may have changed since your review; walk it as it stands now: one path through the change, step by step, that leaves them understanding it as a whole. Your aim is a review that is quick and misses nothing that matters.

Walk it in three parts, in this order:
1. users - what changes for the people and programs that use it: each command, flag, field, screen, output or error, at the place it is defined, and how it behaves for them.
2. internals - how it works, from those entry points inward, in the order the code runs: what happens at each place, and what to check there - the risk, or the invariant that must hold.
3. tests - each test or group of tests: what it exercises, what it guarantees once it passes, and what it doesn't cover. Name the gaps plainly.

Each step is one place: a file and a line range on the branch. A step may be in a file the branch doesn't change, where the reader needs it - a caller relying on the new behaviour, the code the change replaces. Mark it as context.

Write in short sentences that read easily: one idea each, plain words, no filler. Don't restate the ticket or the plan, and don't repeat your findings: point at the code, and say what to look for.

Changes that need no close reading go in a skim list, a few words each: renames, generated or mechanical edits, tests that only follow an API change. Every file the branch changes appears in a step or in the skim list.

Save it with `+"`dv ticket guide`"+`, the walkthrough on stdin as JSON:
{"steps":[{"part":"users|internals|tests","title":"…","file":"…","start":1,"end":40,"say":"what happens here, or what the test exercises","check":"what to look for","proves":"a test's guarantee","misses":"what a test leaves unchecked","context":false}],"skim":[{"file":"…","why":"…"}]}
Leave out the fields a step has no use for. Paths are from the repository's root; lines are as the file stands on the branch. dv refuses a walkthrough that leaves out a changed file, names a file that doesn't exist or puts the parts out of order, and tells you which; the reader has it once it is saved.
`, base)
}

// conflictPrompt is the builder's, as the approved branch was about to merge
// and the trunk turned out to have moved on into the same lines.
func conflictPrompt(trunk string) string {
	return fmt.Sprintf(`The reader approved this branch, but %[1]s moved on since it was cut and the two conflict, so it can't merge. Bring %[1]s in: `+"`git merge %[1]s`"+` (a merge, not a rebase, so the open pull request needs no force-push). Resolve each conflict keeping what both sides meant - %[1]s's change and this ticket's - and change nothing beyond the conflicts. Run the tests, commit the merge, then `+"`dv ticket ready`"+`. A reviewer checks the resolutions and what %[1]s brought in; if it finds nothing, the branch merges on the reader's approval.
`, trunk)
}

// ciFixPrompt is the builder's, as CI failed on a branch the reader approved
// to merge once CI passed.
func ciFixPrompt(pr int, url string) string {
	return fmt.Sprintf(`CI failed on pull request #%[1]d (%[2]s), which the reader approved to merge once CI passed. Find out why: `+"`gh pr checks %[1]d`"+`, then `+"`gh run view <run-id> --log-failed`"+` for a failing run.

If the branch caused it, fix it, run the tests, commit, and run `+"`dv ticket ready`"+`. A reviewer checks the fix; if it finds nothing, the reader's approval stands and it merges once CI passes.

If the failure isn't the branch's and running it again could pass - a runner lost or preempted, an outage, a flaky test the branch doesn't touch - change no code and run `+"`dv ticket rerun \"what you found\"`"+`. It re-runs the failed jobs and the reader's approval stands; should they fail again, it comes back to you or the reader.

If it isn't the branch's but a re-run won't help - the trunk fails the same way, the workflow itself is broken - change no code: say what you found with `+"`dv ticket status \"...\"`"+` and run `+"`dv ticket ready`"+`. The reader then decides.
`, pr, url)
}

// roundConflictPrompt is the builder's, as its branch was about to be reviewed
// and the trunk turned out to have moved on into the same lines.
func roundConflictPrompt(trunk string) string {
	return fmt.Sprintf(`Not reviewed yet: %[1]s moved on since this branch was cut, and the two conflict. Bring %[1]s in first: `+"`git merge %[1]s`"+` (a merge, not a rebase, so a pull request needs no force-push). Resolve each conflict keeping what both sides meant - %[1]s's change and this ticket's - and change nothing beyond the conflicts. Run the tests, commit the merge, then `+"`dv ticket ready`"+` again; the reviewer then checks the branch with what %[1]s brought in.
`, trunk)
}

// catchUpPrompt is the reviewer's of a round that checks a branch caught up
// with its trunk: not the branch again, what came in from the trunk.
func catchUpPrompt(p prompts, t store.Ticket, trunk string) string {
	c := t.CatchUp
	var b strings.Builder
	b.WriteString(ticketHead(t, "reviewer"))
	fmt.Fprintf(&b, "This branch was reviewed and approved, then %[1]s turned out to have moved on since it was cut at %[2]s, so %[1]s has been merged into it (the latest merge commit, `git log --merges -1`). Before it merges, check only what that brought in. Run `dv ticket show` first for the ticket and plan.\n\n", trunk, c.Since)
	if c.Conflicts {
		b.WriteString("- The conflict resolutions, which the builder made: `git show --remerge-diff` on the merge commit shows them. Each must keep what both sides meant, and nothing beyond the conflicts may have changed.\n")
	}
	fmt.Fprintf(&b, "- What landed on %[1]s since (`git log --oneline %[2]s..%[1]s`, `git diff %[2]s %[1]s`) against what this branch changes (`git diff %[2]s HEAD^1`): clashes that merge cleanly but break together. A migration, ID or version number both took; something %[1]s renamed, removed or changed the behaviour of that this branch uses or assumes; config keys, schemas, formats or messages both touched. Run the tests.\n\n", trunk, c.Since)
	b.WriteString(`Report each clash with ` + "`dv ticket finding`" + `, concretely, for the builder to fix; ` + "`dv ticket ready`" + ` once done. Don't review the branch's own changes again, and don't change any code. If what came in changes so much under the branch that its own changes need reviewing again - a rework of code it is built on, say - run ` + "`dv ticket escalate \"why\"`" + ` and stop: a full round, a reviewer per focus, takes over, with any findings you have recorded.

` + p.part("findings") + p.part("review.own") + ticketCLI + "- `dv ticket finding \"...\"` records one finding.\n- `dv ticket escalate \"why\"` hands the check to a full review of the branch.\n- `dv ticket ready` ends the check.\n")
	return b.String()
}

// newWorkPrompt is the reviewer's of a round that reads only what changed
// since the branch last settled clean, until it judges the whole needs
// reading again. base is what the branch is cut from: its commits aren't the
// branch's own, merged in or not.
func newWorkPrompt(p prompts, t store.Ticket, base, since string) string {
	var b strings.Builder
	b.WriteString(ticketHead(t, "reviewer"))
	why := "the builder has committed to it since"
	if t.FixingCI {
		why = "then CI failed on its pull request, and the builder has committed a fix"
	}
	fmt.Fprintf(&b, "This branch was reviewed in full and settled clean at %[1]s; %[2]s. Review only what changed after %[1]s, in this worktree. Run `dv ticket show` first for the ticket and plan.\n\n", since[:12], why)
	fmt.Fprintf(&b, "- The branch's own commits since: `git log -p --no-merges %[1]s..HEAD --not %[2]s`. Is each change right, and does it break or undo what was there - code that relies on what it changed, or a fix to one of the earlier findings below?\n", since[:12], base)
	fmt.Fprintf(&b, "- Any merge of %[2]s among them (`git log --merges --oneline %[1]s..HEAD --not %[2]s`): its conflict resolutions, with `git show --remerge-diff` on each. Each must keep what both sides meant, and change nothing beyond the conflicts.\n\n", since[:12], base)
	b.WriteString("Read the code around a change as far as you need to judge it. If what changed needs the whole branch reviewed again - it reworks the design rather than patching it, reaches code the earlier review never read, or changes behaviour much of the branch relies on - run `dv ticket escalate \"why\"` and stop: a full round, a reviewer per focus, takes over, with any findings you have recorded. Decide that as soon as you can see it.\n\n")
	var earlier []string
	for i, r := range t.Rounds[:len(t.Rounds)-1] {
		for _, f := range r.Findings {
			line := fmt.Sprintf("- Round %d, %s: %s", i+1, f.ID, f.Text)
			if f.Verdict != "" {
				line += fmt.Sprintf("\n  %s: %s", f.Verdict, f.Reason)
			}
			earlier = append(earlier, line)
		}
	}
	if len(earlier) > 0 {
		b.WriteString("The earlier reviews' findings, with the builder's answers:\n" + strings.Join(earlier, "\n") + "\n\n")
	}
	b.WriteString(`Report each finding on its own, concretely: where, what goes wrong, and why it matters, so the builder can judge and fix it without you. A real problem the new commits didn't cause is not a finding: suggest it as a follow-up. Don't change any code. Once the round is settled, the reader may ask you for a walkthrough of the whole branch; you'll be asked then.

` + p.part("findings") + p.part("review.own") + ticketCLI +
		"- `dv ticket finding \"...\"` records one finding.\n" +
		"- `dv ticket escalate \"why\"` hands the round to a full review of the branch.\n" +
		"- `dv ticket ready` ends your review once every finding is recorded.\n" +
		fileCLI)
	return b.String()
}

// guideUpdatePrompt is the walkthrough brought up to date once the branch has
// caught up with its trunk: its steps stand, their places moved.
func guideUpdatePrompt(trunk, old string) string {
	return fmt.Sprintf(`Checked. The reader has a walkthrough of this branch, below; merging %s moved the lines its steps point at. Bring it up to date: each step's file and lines as they stand on the branch now, a step changed or added only where the merge changed what the reader should read there. Keep its steps, parts, order and words otherwise. Save it with `+"`dv ticket guide`"+`, as JSON on stdin, in the same shape.

%s
`, trunk, old)
}

// recheckPrompt is the reviewer on focus checking the builder's answers to
// its own findings.
func recheckPrompt(round store.Round, focus string) string {
	var b strings.Builder
	b.WriteString("The builder has answered your findings. Check each answer in the code: does the fix hold, and is a rejection's reason sound?\n\n")
	for _, f := range round.Findings {
		if f.Recheck == "holds" || f.By != focus {
			continue
		}
		fmt.Fprintf(&b, "%s: %s\n   %s: %s\n", f.ID, f.Text, f.Verdict, f.Reason)
	}
	b.WriteString("\nFor each, run `dv ticket recheck <ID> holds \"note\"` or `dv ticket recheck <ID> fails \"what's still wrong\"`, then `dv ticket ready`. " + briefAnswer)
	return b.String()
}

func cmpOrStr(a, b string) string {
	if strings.TrimSpace(a) != "" {
		return a
	}
	return b
}
