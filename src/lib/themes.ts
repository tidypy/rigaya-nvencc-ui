export type ThemeId =
  | "rtx-dark"
  | "daylight-light"
  | "ada-cyber"
  | "paper-light"
  | "amber-console";

export interface ThemeDefinition {
  id: ThemeId;
  label: string;
  scheme: "dark" | "light";
  swatch: string;
  surfaceSwatch: string;
}

export const THEMES: ThemeDefinition[] = [
  {
    id: "rtx-dark",
    label: "RTX Midnight",
    scheme: "dark",
    swatch: "#10b981",
    surfaceSwatch: "#09090b",
  },
  {
    id: "daylight-light",
    label: "Daylight Studio",
    scheme: "light",
    swatch: "#059669",
    surfaceSwatch: "#f8fafc",
  },
  {
    id: "ada-cyber",
    label: "Ada Cyan",
    scheme: "dark",
    swatch: "#06b6d4",
    surfaceSwatch: "#070d19",
  },
  {
    id: "paper-light",
    label: "Warm Paper",
    scheme: "light",
    swatch: "#0d9488",
    surfaceSwatch: "#f7f5f0",
  },
  {
    id: "amber-console",
    label: "Broadcast Amber",
    scheme: "dark",
    swatch: "#f59e0b",
    surfaceSwatch: "#0c0a09",
  },
];

export const THEME_STORAGE_KEY = "rigaya-nvencc-ui-theme";

export function getInitialTheme(): ThemeId {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY) as ThemeId | null;
    if (saved && THEMES.some((t) => t.id === saved)) {
      return saved;
    }
    if (
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-color-scheme: light)").matches
    ) {
      return "daylight-light";
    }
  } catch {
    // Ignore storage access errors
  }
  return "rtx-dark";
}

export function applyThemeToDom(themeId: ThemeId): void {
  const def = THEMES.find((t) => t.id === themeId) ?? THEMES[0];
  const root = document.documentElement;
  root.setAttribute("data-theme", def.id);
  root.style.colorScheme = def.scheme;
  if (def.scheme === "dark") {
    root.classList.add("dark");
  } else {
    root.classList.remove("dark");
  }
  try {
    localStorage.setItem(THEME_STORAGE_KEY, def.id);
  } catch {
    // Ignore storage access errors
  }
}
