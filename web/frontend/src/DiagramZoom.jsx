import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Modal } from "./Overlays.jsx";
import { IconMinus, IconPlus, IconX } from "./icons.jsx";

const MIN = 0.25;
const MAX = 8;
const clamp = (s) => Math.min(MAX, Math.max(MIN, s));

// openDiagram shows a drawn diagram over the page, fitted to it at first, to
// zoom into with the wheel or buttons and drag about. The diagrams are drawn
// outside React, so the viewer is a root of its own.
export function openDiagram(svg) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  root.render(
    <DiagramZoom
      svg={svg}
      onClose={() => {
        root.unmount();
        host.remove();
      }}
    />,
  );
}

function DiagramZoom({ svg, onClose }) {
  // Offset from the stage's centre, and scale, which is 1 fitted.
  const [view, setView] = useState({ s: 1, x: 0, y: 0 });
  const stage = useRef(null);
  const drag = useRef(null);

  // Zooming about a point keeps what is under it there.
  const zoomAt = (k, px = 0, py = 0) =>
    setView((v) => {
      const s = clamp(v.s * k);
      const r = s / v.s;
      return { s, x: px - (px - v.x) * r, y: py - (py - v.y) * r };
    });

  // React's wheel listener is passive, and could not keep the page from scrolling.
  useEffect(() => {
    const el = stage.current;
    const onWheel = (e) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      zoomAt(Math.exp(-e.deltaY * 0.002), e.clientX - r.left - r.width / 2, e.clientY - r.top - r.height / 2);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  return (
    <Modal onClose={onClose} centred className="viewer diagram-viewer">
      <div className="viewer-head">
        <span className="path">Diagram</span>
        <span className="spacer" />
        <button className="ghost" onClick={() => zoomAt(1 / 1.25)} title="Zoom out" disabled={view.s <= MIN}>
          <IconMinus size={13} />
        </button>
        <button className="ghost diagram-scale" onClick={() => setView({ s: 1, x: 0, y: 0 })} title="Fit it to the window">
          {Math.round(view.s * 100)}%
        </button>
        <button className="ghost" onClick={() => zoomAt(1.25)} title="Zoom in" disabled={view.s >= MAX}>
          <IconPlus size={13} />
        </button>
        <button className="ghost" onClick={onClose} title="Close (Esc)">
          <IconX size={13} />
        </button>
      </div>
      <div
        className="diagram-stage"
        ref={stage}
        onPointerDown={(e) => {
          drag.current = { x: e.clientX - view.x, y: e.clientY - view.y };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (d) setView((v) => ({ ...v, x: e.clientX - d.x, y: e.clientY - d.y }));
        }}
        onPointerUp={() => (drag.current = null)}
        onDoubleClick={() => setView({ s: 1, x: 0, y: 0 })}
      >
        <div
          className="diagram-canvas"
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.s})` }}
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      </div>
    </Modal>
  );
}
