import { useState } from "react";

import { ACCENTS, isLightTheme, setAccent, setLightTheme, storedAccent, type Accent } from "../../lib/display.js";
import { GovCard, GovSectionHead } from "../governance-ui.js";

// The console's look in this browser: cosmetic, nothing the platform enforces.

export function DisplaySection({ onChanged }: { onChanged: (setting: string, values: Record<string, unknown>) => void }) {
  const [light, setLight] = useState(isLightTheme);
  const [accent, setAccentState] = useState<Accent>(storedAccent);

  return (
    <GovCard as="section" aria-label="Display settings" style={{ margin: 0 }}>
      <GovSectionHead title="Display Settings" description="Visual preferences, kept in this browser. Cosmetic only: no effect on infrastructure or compliance posture." />
      <div className="settings-row">
        <div>
          <strong>Light interface</strong>
          <p style={{ fontSize: 13, color: "var(--text-secondary)" }}>Turn off to use the dark interface.</p>
        </div>
        <label className="switch">
          <input
            type="checkbox"
            aria-label="Light interface"
            checked={light}
            onChange={(event) => {
              setLight(event.target.checked);
              setLightTheme(event.target.checked);
              onChanged("visual_theme_mode", { lightTheme: event.target.checked });
            }}
          />
          <span className="slider" />
        </label>
      </div>
      <div className="settings-row">
        <div>
          <strong>Accent color</strong>
          <p style={{ fontSize: 13, color: "var(--text-secondary)" }}>The accent used for actions and selected navigation.</p>
        </div>
        <select
          className="gov-select"
          aria-label="Accent color"
          value={accent}
          onChange={(event) => {
            const next = event.target.value as Accent;
            setAccentState(next);
            setAccent(next);
            onChanged("accent_color_palette", { accent: next });
          }}
        >
          {ACCENTS.map((option) => (
            <option key={option.id} value={option.id}>{option.label}</option>
          ))}
        </select>
      </div>
    </GovCard>
  );
}
