// An agent's question answered where a ticket is listed, without opening its
// session: one question with one answer to pick, sent once Undo has passed.
import { useEffect, useRef, useState } from "react";
import { api } from "./api.js";
import { ROLE_NAME } from "./Board.jsx";

const UNDO_MS = 4000;

// quickQuestion is the request's question when it can be answered by a pick,
// null when it needs the session: several questions, several answers, or a
// permission rather than a question.
export function quickQuestion(req) {
  const qs = req?.tool === "AskUserQuestion" ? req.input?.questions || [] : [];
  return qs.length === 1 && !qs[0].multiSelect ? qs[0] : null;
}

// useQuickAnswer holds a pick until its Undo has passed, then sends it; a pick
// still held when the list goes is sent at once.
export function useQuickAnswer(req) {
  const q = quickQuestion(req);
  const [picked, setPicked] = useState(null);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState("");
  const timer = useRef(0);
  const waiting = useRef(null);
  const send = useRef();
  send.current = (label) =>
    api.claudeAnswer(req.id, { allow: true, answers: { [q.question]: label } }).then(
      () => setSent(true),
      (e) => (setError(e.message), setPicked(null)),
    );
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      if (waiting.current) send.current(waiting.current);
    },
    [],
  );
  const pick = (label) => {
    setError("");
    setPicked(label);
    waiting.current = label;
    timer.current = setTimeout(() => {
      waiting.current = null;
      send.current(label);
    }, UNDO_MS);
  };
  const undo = () => {
    clearTimeout(timer.current);
    waiting.current = null;
    setPicked(null);
  };
  return { q, picked, sent, error, pick, undo };
}

// askerOf names the agent the ticket's question comes from.
export function askerOf(t) {
  const sid = t.askingSession;
  const role = Object.entries(t.sessions || {}).find(([, v]) => v === sid)?.[0];
  if (role) return ROLE_NAME[role] || "An agent";
  if (t.chats?.includes(sid)) return "Its agent";
  if (t.rounds?.some((r) => r.session === sid || r.reviews?.some((v) => v.session === sid))) return "A reviewer";
  return t.scopeQuestion ? `${t.parent}'s scoper` : "An agent";
}
