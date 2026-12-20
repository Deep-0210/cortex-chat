"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";

function questionText(question) {
  return question.content.trim() || (question.files?.length
    ? "Attached: " + question.files.map((file) => file.name).join(", ")
    : "Question");
}

export default function QuestionRail({ questions, activeId, onSelect }) {
  const railRef = useRef(null);
  const markersRef = useRef(null);
  const previewRef = useRef(null);
  const markerRefs = useRef(new Map());
  const [hoveredId, setHoveredId] = useState(null);
  const [focusedId, setFocusedId] = useState(null);
  const [tappedId, setTappedId] = useState(null);
  const previewId = hoveredId || tappedId || focusedId;
  const previewIndex = questions.findIndex((question) => question.id === previewId);
  const fullPreview = previewIndex >= 0 ? questionText(questions[previewIndex]) : "";
  const previewText = fullPreview.length > 420 ? fullPreview.slice(0, 420) + "…" : fullPreview;

  useEffect(() => {
    if (!tappedId) return;
    function dismissPreview(event) {
      if (!railRef.current?.contains(event.target)) setTappedId(null);
    }
    document.addEventListener("pointerdown", dismissPreview);
    return () => document.removeEventListener("pointerdown", dismissPreview);
  }, [tappedId]);

  useLayoutEffect(() => {
    const marker = markerRefs.current.get(activeId);
    const stack = markersRef.current;
    if (!marker || !stack) return;
    const bounds = marker.getBoundingClientRect();
    const visible = stack.getBoundingClientRect();
    if (bounds.top < visible.top) stack.scrollTop += bounds.top - visible.top;
    else if (bounds.bottom > visible.bottom) stack.scrollTop += bounds.bottom - visible.bottom;
  }, [activeId]);

  useLayoutEffect(() => {
    if (!previewId || !previewText) return;
    const rail = railRef.current;
    const stack = markersRef.current;
    const preview = previewRef.current;
    const marker = markerRefs.current.get(previewId);
    if (!rail || !stack || !preview || !marker) return;

    function positionPreview() {
      const bounds = marker.getBoundingClientRect();
      const visible = stack.getBoundingClientRect();
      const frame = rail.getBoundingClientRect();
      if (bounds.bottom <= visible.top || bounds.top >= visible.bottom) {
        preview.style.visibility = "hidden";
        return;
      }
      preview.style.visibility = "visible";
      const center = bounds.top + bounds.height / 2 - frame.top;
      preview.style.top = Math.max(6, Math.min(frame.height - preview.offsetHeight - 6, center - preview.offsetHeight / 2)) + "px";
    }

    positionPreview();
    stack.addEventListener("scroll", positionPreview, { passive: true });
    const observer = new ResizeObserver(positionPreview);
    observer.observe(rail);
    return () => {
      stack.removeEventListener("scroll", positionPreview);
      observer.disconnect();
    };
  }, [previewId, previewText]);

  return (
    <nav className="question-rail" aria-label="Conversation questions" ref={railRef}>
      <div className="question-markers" ref={markersRef}>
        {questions.map((question, index) => {
          const text = questionText(question);
          return (
            <button
              key={question.id}
              type="button"
              className="question-marker"
              ref={(element) => {
                if (element) markerRefs.current.set(question.id, element);
                else markerRefs.current.delete(question.id);
              }}
              aria-label={"Question " + (index + 1) + ": " + text.slice(0, 200)}
              aria-current={question.id === activeId ? "location" : undefined}
              aria-controls={"question-" + question.id}
              onPointerEnter={(event) => {
                if (event.pointerType !== "touch") {
                  setTappedId(null);
                  setHoveredId(question.id);
                }
              }}
              onPointerDown={(event) => {
                if (event.pointerType === "touch") {
                  setHoveredId(null);
                  setFocusedId(null);
                  setTappedId(question.id);
                }
              }}
              onPointerCancel={() => setTappedId(null)}
              onPointerLeave={() => setHoveredId(null)}
              onFocus={(event) => {
                if (event.currentTarget.matches(":focus-visible")) {
                  setTappedId(null);
                  setFocusedId(question.id);
                }
              }}
              onBlur={() => setFocusedId(null)}
              onClick={() => onSelect(question.id)}
            >
              <span className="question-marker-line" />
            </button>
          );
        })}
      </div>
      {previewText && (
        <div className="question-preview" ref={previewRef} role="tooltip">
          <strong>Question {previewIndex + 1}</strong>
          <span>{previewText}</span>
        </div>
      )}
    </nav>
  );
}
