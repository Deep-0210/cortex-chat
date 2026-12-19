"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Icon } from "./icons";

export default function SelectMenu({ label, value, options, onChange, className = "", prefix, placement = "bottom" }) {
  const id = useId();
  const triggerRef = useRef(null);
  const panelRef = useRef(null);
  const [open, setOpen] = useState(false);
  const selected = options.find((option) => option.value === value);

  function positionPanel() {
    const trigger = triggerRef.current.getBoundingClientRect();
    const panel = panelRef.current;
    const margin = 10;
    const gap = 7;
    const above = trigger.top - margin - gap;
    const below = window.innerHeight - trigger.bottom - margin - gap;
    const height = panel.scrollHeight + 2;
    const upward = placement === "top"
      ? above >= height || above >= below
      : below < height && above > below;

    panel.style.maxHeight = Math.max(0, upward ? above : below) + "px";
    const left = Math.min(trigger.left, window.innerWidth - panel.offsetWidth - margin);
    panel.style.left = Math.max(margin, left) + "px";
    panel.style.top = (upward ? trigger.top - gap - panel.offsetHeight : trigger.bottom + gap) + "px";
  }

  useEffect(() => {
    if (!open) return;
    window.addEventListener("resize", positionPanel);
    window.addEventListener("scroll", positionPanel, true);
    return () => {
      window.removeEventListener("resize", positionPanel);
      window.removeEventListener("scroll", positionPanel, true);
    };
  }, [open, placement]);

  function closePanel(restoreFocus = true) {
    if (panelRef.current.matches(":popover-open")) panelRef.current.hidePopover();
    if (restoreFocus) triggerRef.current.focus({ preventScroll: true });
  }

  function openPanel() {
    const panel = panelRef.current;
    panel.showPopover();
    positionPanel();
    const item = panel.querySelector('[aria-checked="true"]') || panel.querySelector('[role="menuitemradio"]');
    item?.focus();
  }

  function moveFocus(event) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closePanel();
      return;
    }
    const items = [...panelRef.current.querySelectorAll('[role="menuitemradio"]')];
    const index = items.indexOf(document.activeElement);
    const indexes = {
      ArrowDown: (index + 1) % items.length,
      ArrowUp: (index + items.length - 1) % items.length,
      Home: 0,
      End: items.length - 1
    };
    if (event.key in indexes) {
      event.preventDefault();
      items[indexes[event.key]]?.focus();
    } else if (event.key.length === 1 && event.key !== " " && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const ordered = [...items.slice(index + 1), ...items.slice(0, index + 1)];
      const match = ordered.find((item) => item.textContent.trim().toLowerCase().startsWith(event.key.toLowerCase()));
      if (match) {
        event.preventDefault();
        match.focus();
      }
    }
  }

  return (
    <div className={"select-menu-control " + className}>
      <button
        ref={triggerRef}
        type="button"
        className="select-menu-trigger"
        aria-label={label + ": " + (selected?.label || value)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => panelRef.current.matches(":popover-open") ? closePanel() : openPanel()}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            if (!panelRef.current.matches(":popover-open")) openPanel();
          }
        }}
      >
        {prefix && <span className="select-menu-prefix">{prefix}</span>}
        {selected?.icon && <Icon name={selected.icon} className="select-menu-trigger-icon" />}
        <span className="select-menu-value" title={selected?.label || value}>{selected?.label || value}</span>
        <Icon name="chevron" className="select-menu-chevron" />
      </button>
      <div
        id={id}
        ref={panelRef}
        className="select-menu-panel"
        popover="auto"
        role="menu"
        aria-label={label}
        onToggle={(event) => setOpen(event.currentTarget.matches(":popover-open"))}
        onKeyDown={moveFocus}
        onBlur={(event) => {
          const next = event.relatedTarget;
          if (next && !event.currentTarget.contains(next) && next !== triggerRef.current) closePanel(false);
        }}
      >
        <div className="select-menu-heading" aria-hidden="true">{label}</div>
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            className="select-menu-option"
            role="menuitemradio"
            aria-checked={option.value === value}
            tabIndex={option.value === value ? 0 : -1}
            onClick={() => {
              onChange(option.value);
              closePanel();
            }}
          >
            {option.icon && <span className="select-menu-option-icon"><Icon name={option.icon} /></span>}
            <span className="select-menu-option-text">
              <span>{option.label}</span>
              {option.description && <small>{option.description}</small>}
            </span>
            <Icon name="check" className="select-menu-check" />
          </button>
        ))}
      </div>
    </div>
  );
}
