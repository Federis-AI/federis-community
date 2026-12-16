/**
 * Tooltip — ? icon trigger with a JS-positioned bubble.
 *
 * Usage:
 *   <Tooltip text="Explain what this does." />
 *   <LabelWithHelp label="Field Name" tooltip="Explain the field." />
 *   <SectionHelp title="Section Name" tooltip="Explain the section." />
 *
 * Previously this was pure CSS (:hover + position:absolute, opening either
 * "up" or "down" off a static default), which can't know how much space is
 * actually free around any given icon — it was a guess, not a measurement,
 * and it guessed wrong constantly: an icon near the top of a modal with its
 * own field directly underneath (a very common layout here — a field's own
 * "?" sits right above that field's input) had the bubble open straight
 * onto that same input either way. Now the bubble is measured against the
 * icon's real position and the viewport on every hover (via a ref + a
 * portal to document.body, so it's never clipped by a scrollable modal's
 * own overflow) and clamped to whichever side actually has room.
 */
import { useCallback, useRef, useState } from "react";
import { createPortal } from "react-dom";

const BUBBLE_MAX_WIDTH = 280;
const GAP = 8;
const VIEWPORT_MARGIN = 12;

type TooltipProps = {
  text: string;
  // Kept for existing call sites that pass this — no longer used to pick a
  // static side (real measurement replaces it), but harmless to accept.
  direction?: "up" | "down";
};

type BubblePosition = {
  left: number;
  top?: number;
  bottom?: number;
};

/** Inline ? icon that shows a measured, viewport-clamped tooltip bubble on hover/focus. */
export function Tooltip({ text }: TooltipProps) {
  const iconRef = useRef<HTMLSpanElement>(null);
  const [position, setPosition] = useState<BubblePosition | null>(null);

  const show = useCallback(() => {
    const el = iconRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();

    // Prefer opening below the icon; only flip above it when there's
    // genuinely more room that direction (e.g. an icon near the bottom of
    // a scrolled modal) — a real comparison, not a fixed guess.
    const spaceBelow = window.innerHeight - rect.bottom;
    const spaceAbove = rect.top;
    const openAbove = spaceBelow < 80 && spaceAbove > spaceBelow;

    // Anchor to the icon's left edge, then clamp so the bubble can never
    // extend past the viewport on either side regardless of where the
    // icon sits in its own container.
    const left = Math.min(
      Math.max(rect.left, VIEWPORT_MARGIN),
      window.innerWidth - BUBBLE_MAX_WIDTH - VIEWPORT_MARGIN
    );

    setPosition(
      openAbove
        ? { left, bottom: window.innerHeight - rect.top + GAP }
        : { left, top: rect.bottom + GAP }
    );
  }, []);

  const hide = useCallback(() => setPosition(null), []);

  return (
    <>
      <span
        ref={iconRef}
        className="tooltip-icon"
        onMouseEnter={show}
        onMouseLeave={hide}
        onFocus={show}
        onBlur={hide}
        tabIndex={0}
        role="note"
        aria-label={text}
      >
        ?
      </span>
      {position &&
        createPortal(
          <div
            className="tooltip-bubble tooltip-bubble--portal"
            style={{
              left: position.left,
              top: position.top,
              bottom: position.bottom
            }}
          >
            {text}
          </div>,
          document.body
        )}
    </>
  );
}

type LabelWithHelpProps = {
  label: string;
  tooltip: string;
  htmlFor?: string;
  direction?: "up" | "down";
};

/** form-label row with an inline ? tooltip icon. */
export function LabelWithHelp({ label, tooltip, htmlFor }: LabelWithHelpProps) {
  return (
    <div className="form-label-row">
      <label className="form-label" htmlFor={htmlFor}>{label}</label>
      <Tooltip text={tooltip} />
    </div>
  );
}

type SectionHelpProps = {
  title: string;
  tooltip: string;
  className?: string;
  style?: React.CSSProperties;
};

import React from "react";

/** Panel/section title with a trailing ? tooltip icon. */
export function SectionHelp({ title, tooltip, className, style }: SectionHelpProps) {
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", ...style }} className={className}>
      {title}
      <Tooltip text={tooltip} />
    </span>
  );
}
