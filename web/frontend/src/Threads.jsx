import { createContext, useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import MarkdownIt from "markdown-it";
import { linkPaths, Markdown } from "./links.js";
import { mathSyntax } from "./math.js";
import { cx, isSearchKey, LRM, modKey, relTime, searchSeed, useDismiss, useFixedMenu } from "./util.js";
import { AgentIcon, IconAsk, IconCheck, IconChevronDown, IconNewSession, IconReply, IconSpark, IconUndo } from "./icons.jsx";
import { FileIcon } from "./fileicons.jsx";
import { useBack } from "./phone/back.js";

// Comment bodies are markdown. Links are rendered but HTML is not, since the
// text is written locally and there is no reason to let it inject markup.
const md = mathSyntax(linkPaths(new MarkdownIt({ html: false, linkify: true, breaks: true })));

// onAttach(thread, to), where given, sends a thread to a session's message
// box; it is offered in the panel alone, where comments are handed over.
// ticked and onTick(id, on) put a tick on each, for sending several at once.
export function ThreadList({ threads, onAction, onAttach, compact, ticked, onTick }) {
  return (
    <div className={cx("threads", compact && "threads-compact")}>
      {threads.map((t) => (
        <Thread
          key={t.id}
          thread={t}
          onAction={onAction}
          onAttach={onAttach}
          compact={compact}
          ticked={!!ticked?.has(t.id)}
          onTick={onTick}
        />
      ))}
    </div>
  );
}

// Quote is the lines a thread was left on, the part selected marked in them,
// or written under them when it cannot be found there.
function Quote({ lines, excerpt }) {
  const text = lines.slice(0, 6).join("\n") + (lines.length > 6 ? "\n..." : "");
  const at = excerpt ? findLoose(text, excerpt) : null;
  return (
    <>
      <pre className="quote">
        {at ? (
          <>
            {text.slice(0, at[0])}
            <mark className="quote-pick">{text.slice(at[0], at[1])}</mark>
            {text.slice(at[1])}
          </>
        ) : (
          text
        )}
      </pre>
      {excerpt && !at && (
        <div className="quote-picked">
          <span className="dim">Selected</span> {excerpt}
        </div>
      )}
    </>
  );
}

// findLoose is where an excerpt is in the text: as it is, else with any run of
// spaces and markup between its words, as a rendered selection reads its source.
function findLoose(text, excerpt) {
  const i = text.indexOf(excerpt);
  if (i >= 0) return [i, i + excerpt.length];
  const words = excerpt.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (!words.length) return null;
  const m = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^\\p{L}\\p{N}]+"), "u").exec(text);
  return m ? [m.index, m.index + m[0].length] : null;
}

// The agent a comment's author names, for its mark; a person gets none.
const agentOf = (author) =>
  /codex/i.test(author) ? "codex" : /antigravity|\bagy\b|gemini/i.test(author) ? "agy" : /claude/i.test(author) ? "claude" : null;

function Thread({ thread, onAction, onAttach, compact, ticked, onTick }) {
  const [replying, setReplying] = useState(false);
  const [editing, setEditing] = useState(null);

  return (
    <article className={cx("thread", thread.resolved && "resolved")} data-thread={thread.id}>
      {/* Under its one line, a quote of it would only say that line again. */}
      {!compact && thread.quote?.length > 0 && (thread.quote.length > 1 || thread.excerpt) && <Quote lines={thread.quote} excerpt={thread.excerpt} />}
      {compact && (
        <div className="thread-head">
          {onTick && (
            <input
              type="checkbox"
              className="tick thread-tick"
              checked={ticked}
              onChange={(e) => onTick(thread.id, e.target.checked)}
              title="Pick it to send with the others"
            />
          )}
          <FileIcon path={thread.file} size={12} />
          <button className="thread-loc" onClick={() => onAction({ type: "jump", thread })} title="Jump to this line">
            {LRM}
            {thread.file}
            {thread.startLine > 0 && (
              <span className="dim">
                :{thread.startLine}
                {thread.endLine !== thread.startLine ? `-${thread.endLine}` : ""}
              </span>
            )}
          </button>
        </div>
      )}

      {thread.comments.map((c, i) => (
        <div className="comment" key={c.id}>
          <div className="comment-head">
            {agentOf(c.author) && <AgentIcon agent={agentOf(c.author)} size={12} />}
            <strong>{c.author}</strong>
            <span className="dim">{relTime(c.createdAt)}</span>
            {c.updatedAt && <span className="dim">(edited)</span>}
            <span className="spacer" />
            <div className="comment-actions">
              <button onClick={() => setEditing({ id: c.id, body: c.body })}>Edit</button>
              <button onClick={() => onAction({ type: "deleteComment", thread, commentId: c.id })}>Delete</button>
            </div>
          </div>
          {editing?.id === c.id ? (
            <Composer
              initial={editing.body}
              submitLabel="Save"
              autoFocus
              onCancel={() => setEditing(null)}
              onSubmit={async (body) => {
                await onAction({ type: "editComment", thread, commentId: c.id, body });
                setEditing(null);
              }}
            />
          ) : (
            <Markdown md={md} text={c.body} className="markdown" />
          )}
          {/* A draft goes out with an answer, so there is nothing to reply to or resolve. */}
          {i === thread.comments.length - 1 && !replying && !editing && !thread.draft && (
            <div className="thread-foot">
              <button className="thread-act" onClick={() => setReplying(true)}>
                <IconReply size={13} /> Reply
              </button>
              <button
                className="thread-act"
                onClick={() => onAction({ type: "resolve", thread, resolved: !thread.resolved })}
              >
                {thread.resolved ? <IconUndo size={13} /> : <IconCheck size={13} />}
                {thread.resolved ? "Reopen" : "Resolve"}
              </button>
              {thread.resolved ? (
                <span className="resolved-tag">
                  <IconCheck size={12} /> resolved
                </span>
              ) : (
                compact && onAttach && <AttachButton what="this comment" onClick={(to) => onAttach(thread, to)} />
              )}
            </div>
          )}
        </div>
      ))}

      {replying && (
        <Composer
          autoFocus
          submitLabel="Reply"
          onCancel={() => setReplying(false)}
          onSubmit={async (body) => {
            await onAction({ type: "reply", thread, body });
            setReplying(false);
          }}
        />
      )}
    </article>
  );
}

// AttachTarget is the sessions code can be added to, and the one it goes to:
// { choices: [{ id, label }], target, onTarget }, target "" being a new
// session when there is none to choose.
export const AttachTarget = createContext(null);

// AttachButton sends code to a session's message box, in the Agent view, and
// goes there: what it sends waits for you to write the rest and send it.
// onClick is given the session it goes to, "" for a new one; its menu picks
// another, which stays picked, or a new one. what is what it sends, as "this
// file"; instead, that it goes in place of something else. ask, where the
// Ask panel is, is what to ask about instead: it returns { a, question }.
export function AttachButton({ className, onClick, what, instead, ask }) {
  const t = useContext(AttachTarget);
  const [open, setOpen] = useState(false);
  const menu = useRef(null);
  const ref = useDismiss(open, () => setOpen(false), menu);
  const at = useFixedMenu(open, ref, menu);
  // Fixed where it opened, it closes rather than drift from the button.
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onScroll = (e) => menu.current?.contains(e.target) || close();
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);
  const to = t?.choices.find((c) => c.id === t.target);
  const send = `Send ${what ? what + " " : ""}to a session's message box`;
  const title = t ? `${send.replace("a session's", "the")} of Claude${instead ? ", in place of what is there" : ""}, in ${to ? to.label : "a new session"}` : send;
  return (
    <span className={cx("attach-split", className)} ref={ref}>
      {/* It goes to the box, not to the agent: you write the rest and send it there. */}
      {/* Where it goes is in the title and marked in the menu, which keeps the button short. */}
      <button
        className={cx("attach-btn", to && "attach-picked")}
        onClick={() => onClick(t?.target)}
        title={title}
      >
        <IconSpark size={12} />
        <span className="btn-label">Send</span>
      </button>
      {/* A new session is the menu's last choice, so there is one whenever a session is. */}
      {to && (
        <button
          className="attach-btn attach-to"
          onClick={() => setOpen((o) => !o)}
          title="Pick the session to send to, or a new one"
          aria-expanded={open}
        >
          <IconChevronDown size={10} />
        </button>
      )}
      {t?.onAsk && ask && (
        <button
          className="attach-btn attach-ask"
          onClick={() => {
            const { a, question } = ask();
            t.onAsk(a, question);
          }}
          title={`Ask about ${what || "this"}, answered in the side panel`}
        >
          <IconAsk size={13} />
        </button>
      )}
      {/* In the page's top layer: a file card clips what overflows it. */}
      {open &&
        createPortal(
        <div className="model-list attach-menu" ref={menu} style={at}>
          <div className="branch-sep">Send to</div>
          {t.choices.map((c) => (
            <button
              key={c.id}
              className="branch-row"
              title={c.label}
              onClick={() => {
                setOpen(false);
                t.onTarget(c.id);
                onClick(c.id);
              }}
            >
              <AgentIcon agent={c.agent} size={14} />
              <span className="branch-name ui">{c.label}</span>
              {c.id === t.target && <IconCheck size={14} className="branch-tick" />}
            </button>
          ))}
          <button
            className="branch-row create"
            onClick={() => {
              setOpen(false);
              onClick("");
            }}
            title="Send to a new session, and go to it"
          >
            <IconNewSession size={14} />
            <span className="branch-name ui">New session</span>
          </button>
        </div>,
          document.body,
        )}
    </span>
  );
}

// Composer is the single text box used for new threads, replies and edits.
// aside is drawn beside its buttons, or drawn from what is typed when a
// function. Cmd/Ctrl+Enter submits. Escape cancels only when that loses nothing typed;
// a draft is let go of with Cancel. `selected` is the code whose selection
// opened it: opening the composer took that selection away, so the search keys
// look for it here.
export function Composer({
  title, initial = "", submitLabel = "Comment", autoFocus, aside, selected = "", onSearch, onSubmit, onCancel,
}) {
  const [body, setBody] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ref = useRef(null);
  const bodyRef = useRef(initial);
  const pressedInside = useRef(null); // the last mousedown in the composer
  bodyRef.current = body;
  const draft = body.trim() !== initial.trim();
  // Android's Back is its Escape, but a draft goes only when that is said; kept,
  // Back is armed again.
  const [armed, setArmed] = useState(true);
  useBack(armed && !!onCancel, () => {
    if (!draft || confirm("Discard what you wrote?")) onCancel();
    else setArmed(false);
  });
  useEffect(() => {
    if (!armed) setArmed(true);
  }, [armed]);

  useEffect(() => {
    if (autoFocus && ref.current) {
      ref.current.focus();
      ref.current.selectionStart = ref.current.value.length;
    }
  }, [autoFocus]);

  // Clicking away dismisses a composer nobody has typed into, so opening one by
  // accident costs nothing. Anything half-written stays put, and an edit of an
  // existing comment is never dismissed this way. Inside is the composer's React
  // tree rather than its DOM, which takes in the Add to menu portaled out of it.
  useEffect(() => {
    if (!onCancel || initial !== "") return;
    const onDown = (e) => {
      if (e === pressedInside.current || bodyRef.current.trim() !== "") return;
      onCancel();
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [onCancel, initial]);

  const submit = async () => {
    if (!body.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      await onSubmit(body.trim());
      setBody("");
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="composer"
      onMouseDownCapture={(e) => (pressedInside.current = e.nativeEvent)}
      data-draft={draft || undefined}
      data-selected={selected || undefined}
    >
      {title && <div className="composer-title">{title}</div>}
      <textarea
        ref={ref}
        value={body}
        rows={Math.min(12, Math.max(3, body.split("\n").length + 1))}
        placeholder="Leave a comment. Markdown supported."
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            submit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            if (!draft) onCancel?.();
          } else if (onSearch && isSearchKey(e)) {
            e.preventDefault();
            const t = e.currentTarget;
            onSearch(searchSeed(t.value.slice(t.selectionStart, t.selectionEnd)) || selected);
            // The code was selected to search it, not to comment on it.
            if (selected && !draft) onCancel?.();
          }
          e.stopPropagation();
        }}
      />
      {error && <div className="composer-error">{error}</div>}
      <div className="composer-actions">
        <span className="hint keys-hint">
          <kbd>{modKey}</kbd>
          <kbd>Enter</kbd> to save
        </span>
        {typeof aside === "function" ? aside(body.trim()) : aside}
        <span className="spacer" />
        {onCancel && (
          <button className="ghost" onClick={onCancel}>
            Cancel
          </button>
        )}
        <button className="primary" onClick={submit} disabled={!body.trim() || busy}>
          {busy ? "Saving..." : submitLabel}
        </button>
      </div>
    </div>
  );
}
