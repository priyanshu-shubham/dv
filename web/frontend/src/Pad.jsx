import { useEffect, useRef } from "react";
import { usePref } from "./prefs.js";
import { Modal } from "./Overlays.jsx";
import { IconX } from "./icons.jsx";

// Pad is the reader's own free text. It is kept with their settings, so every
// folder and device has the same one, saved as a draft is. focus moving puts
// the caret in it, where it was left.
export function Pad({ focus }) {
  const [text, setText] = usePref("user", "pad", "");
  const ref = useRef(null);
  useEffect(() => {
    if (!focus) return;
    const el = ref.current;
    const at = Math.min(padCaret, el.value.length);
    el.setSelectionRange(at, at);
    el.focus();
  }, [focus]);
  return (
    <textarea
      ref={ref}
      className="pad"
      value={text}
      placeholder="Notes to yourself, the same in every folder"
      onChange={(e) => setText(e.target.value)}
      onBlur={(e) => (padCaret = e.target.selectionStart)}
    />
  );
}
let padCaret = Infinity;

// PadDialog is the pad over the page, with room for more than a quick note.
export function PadDialog({ onClose }) {
  return (
    <Modal onClose={onClose} centred className="pad-dialog">
      <div className="viewer-head dialog-head">
        <span className="path">Pad</span>
        <span className="spacer" />
        <button className="ghost" onClick={onClose} title="Close (Esc)">
          <IconX size={13} />
        </button>
      </div>
      <Pad focus={1} />
    </Modal>
  );
}

// padLine is the pad's first line with words in it, which its folded pane shows.
export const padLine = (text) => (text || "").split("\n").find((l) => l.trim())?.trim() || "";
