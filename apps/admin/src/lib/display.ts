// The console's look, kept in this browser: the light or dark interface and
// the accent colour. main.tsx applies both before the first render.

export const THEME_KEY = "federis.admin.theme";
export const ACCENT_KEY = "federis.admin.accent";

export type Accent = "cyan" | "purple" | "blue";
export const ACCENTS: ReadonlyArray<{ id: Accent; label: string; color: string | null }> = [
  { id: "cyan", label: "Teal / Cyan", color: null },
  { id: "purple", label: "Royal Purple", color: "#a855f7" },
  { id: "blue", label: "Sovereign Blue", color: "#3b82f6" }
];

const read = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const write = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    // The look still applies for this visit; it is not remembered.
  }
};

export const isLightTheme = (): boolean => (read(THEME_KEY) ?? "light") === "light";

export const setLightTheme = (light: boolean): void => {
  write(THEME_KEY, light ? "light" : "dark");
  document.body.classList.toggle("light-theme", light);
};

export const storedAccent = (): Accent => {
  const saved = read(ACCENT_KEY);
  return ACCENTS.some((accent) => accent.id === saved) ? (saved as Accent) : "cyan";
};

/** The default accent is the theme's own; the others override it. */
export const setAccent = (id: Accent): void => {
  write(ACCENT_KEY, id);
  const color = ACCENTS.find((accent) => accent.id === id)?.color ?? null;
  if (color) document.documentElement.style.setProperty("--accent-cyan", color);
  else document.documentElement.style.removeProperty("--accent-cyan");
};

export const applyStoredDisplay = (): void => {
  document.body.classList.toggle("light-theme", isLightTheme());
  setAccent(storedAccent());
};
