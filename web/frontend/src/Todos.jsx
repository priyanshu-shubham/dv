import { useRef, useState } from "react";
import { api } from "./api.js";
import { cx, relTime } from "./util.js";
import { secretsInText } from "./secrets.js";
import { AgentIcon, IconArrowUp, IconTodo, IconX } from "./icons.jsx";

const NONE = [];

// todoItem is Agent mode's To do pane: what was left for later in the
// session on screen, a box to add to it, and the other sessions' below.
export function todoItem({ todos: all, sessions, activeId, onSelect, onChanged }) {
  const todos = all || {};
  const mine = (activeId && todos[activeId]) || NONE;
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const others = Object.entries(todos).filter(([id, list]) => id !== activeId && list?.length && byId.has(id));
  const elsewhere = others.reduce((n, [, list]) => n + list.length, 0);
  return {
    id: "todo",
    label: "To do",
    summary: (
      <>
        {mine.length > 0 && <span className="pane-count">{mine.length}</span>}
        {elsewhere > 0 && <span className="todo-elsewhere">+{elsewhere} elsewhere</span>}
      </>
    ),
    title: "What was left for later, by its agent or by you; sending one asks its session to do it",
    startsFolded: mine.length === 0 && elsewhere === 0,
    body: <TodoList mine={mine} others={others} byId={byId} activeId={activeId} onSelect={onSelect} onChanged={onChanged} />,
  };
}

function TodoList({ mine, others, byId, activeId, onSelect, onChanged }) {
  const [busy, setBusy] = useState(() => new Set());
  const [error, setError] = useState(null);
  const act = (key, run) => {
    setBusy((b) => new Set(b).add(key));
    setError(null);
    return run()
      .then(
        () => (onChanged(), true),
        (e) => (setError({ key, text: e.message }), false),
      )
      .finally(() => setBusy((b) => (b.delete(key), new Set(b))));
  };
  const entry = (sid, t) => {
    const key = `${sid}:${t.id}`;
    const s = byId.get(sid);
    return (
      <div key={key} className={cx("todo", busy.has(key) && "busy")}>
        <div className="todo-text" title={t.text}>
          {secretsInText(t.text)}
        </div>
        <div className="todo-meta">
          {t.agent ? <AgentIcon agent={s?.agent || "claude"} size={11} /> : <span className="todo-you">You</span>}
          <span>{relTime(t.added)}</span>
          <span className="spacer" />
          <button className="ghost todo-remove" title="Take it off the list" disabled={busy.has(key)} onClick={() => act(key, () => api.todoDone(sid, t.id))}>
            <IconX size={11} />
          </button>
          <button
            className="todo-send"
            title={`Send it to ${sid === activeId ? "this session" : `“${s?.title || "its session"}”`} to do now`}
            disabled={busy.has(key)}
            onClick={() => act(key, () => api.todoSend(sid, t.id)).then((ok) => ok && sid !== activeId && onSelect(sid))}
          >
            <IconArrowUp size={12} />
            Do it
          </button>
        </div>
        {error?.key === key && <div className="todo-error">{error.text}</div>}
      </div>
    );
  };
  return (
    <div className="todos">
      {activeId && <TodoAdd onAdd={(text) => act("add", () => api.todoAdd(activeId, text))} adding={busy.has("add")} />}
      {error?.key === "add" && <div className="todo-error">{error.text}</div>}
      <div className="todo-list">
        {mine.map((t) => entry(activeId, t))}
        {mine.length === 0 && (
          <div className="todo-empty">
            <IconTodo size={16} />
            <span>{activeId ? "Nothing left for later in this session. Its agent adds what it puts off, or add your own above." : "Open a session to see what it left for later."}</span>
          </div>
        )}
        {others.map(([sid, list]) => (
          <div key={sid} className="todo-group">
            <button className="todo-group-head" title="Open this session" onClick={() => onSelect(sid)}>
              <AgentIcon agent={byId.get(sid)?.agent || "claude"} size={11} />
              <span className="todo-group-title">{byId.get(sid)?.title || byId.get(sid)?.prompt || "New session"}</span>
              <span className="todo-group-count">{list.length}</span>
            </button>
            {list.map((t) => entry(sid, t))}
          </div>
        ))}
      </div>
    </div>
  );
}

// TodoAdd is one line until it holds more; Enter adds, Shift+Enter breaks the line.
function TodoAdd({ onAdd, adding }) {
  const [text, setText] = useState("");
  const box = useRef(null);
  const add = () => {
    if (!text.trim() || adding) return;
    onAdd(text.trim()).then((ok) => {
      if (!ok) return;
      setText("");
      if (box.current) box.current.style.height = "";
    });
  };
  return (
    <div className="todo-add">
      <textarea
        ref={box}
        rows={1}
        value={text}
        placeholder="Add a to-do for this session"
        onChange={(e) => {
          setText(e.target.value);
          e.target.style.height = "auto";
          e.target.style.height = e.target.scrollHeight + 2 + "px";
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            add();
          } else if (e.key === "Escape") e.currentTarget.blur();
        }}
      />
      {text.trim() && (
        <button className="todo-add-go" title="Add (Enter)" disabled={adding} onClick={add}>
          <IconArrowUp size={12} />
        </button>
      )}
    </div>
  );
}

// TodoCount is a session card's mark of what it has left to do.
export const TodoCount = ({ n }) =>
  n > 0 && (
    <span className="session-todo" title={`${n} to do`}>
      <IconTodo size={11} />
      {n}
    </span>
  );
