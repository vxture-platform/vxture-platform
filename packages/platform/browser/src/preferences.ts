"use client";

/**
 * Platform preference persistence and first-paint theme for portal hosts.
 * @package @vxture/platform-browser
 * @layer Infrastructure
 * @category preferences
 * @author AI-Generated
 * @date 2026-12-28
 */
import {
  createElement,
  useLayoutEffect,
  useState,
  type ReactNode,
} from "react";
import {
  ControlledThemeProvider,
  ShellSidebarNav,
} from "@vxture/design-system";
import type { ComponentProps } from "react";
import { PREFERENCE_CONSTANTS, THEME_CONSTANTS } from "@vxture/design-tokens";
import {
  getGlobalUserPreferences,
  setGlobalUserPreferences,
  subscribeToGlobalPreferenceChanges,
  type DensityPreference,
  type GlobalUserPreferences,
} from "./utils/preferences.utils";

// ============================================================================
// First paint
// ============================================================================

const DARK_QUERY = "(prefers-color-scheme: dark)";
const preferenceKeys = {
  theme: [THEME_CONSTANTS.STORAGE_KEY, "theme", THEME_CONSTANTS.COOKIE_KEY],
  density: [
    PREFERENCE_CONSTANTS.DENSITY_STORAGE_KEY,
    PREFERENCE_CONSTANTS.DENSITY_COOKIE_KEY,
  ],
  fontSize: [
    PREFERENCE_CONSTANTS.FONTSIZE_STORAGE_KEY,
    PREFERENCE_CONSTANTS.FONTSIZE_COOKIE_KEY,
  ],
};

const bootstrapScript = `(function () {
  var keys = ${JSON.stringify(preferenceKeys)};
  function stored(key) {
    try { return localStorage.getItem(key); } catch (_) { return null; }
  }
  function cookie(key) {
    var prefix = key + '=';
    var entry = document.cookie.split(';').map(function (part) {
      return part.trim();
    }).find(function (part) { return part.indexOf(prefix) === 0; });
    return entry ? entry.slice(prefix.length) : null;
  }
  var mode = stored(keys.theme[0]) || stored(keys.theme[1]) || cookie(keys.theme[2]);
  var dark = mode === 'dark' || (mode !== 'light' && matchMedia(${JSON.stringify(DARK_QUERY)}).matches);
  var density = stored(keys.density[0]) || cookie(keys.density[1]);
  var fontSize = stored(keys.fontSize[0]) || cookie(keys.fontSize[1]);
  if (density !== 'compact' && density !== 'comfortable') density = 'default';
  if (fontSize !== 'small' && fontSize !== 'large') fontSize = 'default';
  var root = document.documentElement;
  root.classList.toggle('dark', dark);
  root.style.colorScheme = dark ? 'dark' : 'light';
  root.classList.add('density-' + density, 'vx-font-' + fontSize);
  root.dataset.vxFontSize = fontSize;
})();`;

/** Render the static preference bootstrap in the document head. */
export function PlatformPreferenceBootstrap() {
  return createElement("script", {
    dangerouslySetInnerHTML: { __html: bootstrapScript },
  });
}

// ============================================================================
// Hydrated preferences
// ============================================================================

type PreferenceProps = {
  children: ReactNode;
  defaultMode?: GlobalUserPreferences["theme"];
  defaultDensity?: DensityPreference;
};

/** Use the platform preference store with the DS visual context. */
export function PlatformPreferences({
  children,
  defaultMode = THEME_CONSTANTS.DEFAULT_THEME,
  defaultDensity = "default",
}: PreferenceProps) {
  const [preferences, setPreferences] = useState(() => ({
    theme: defaultMode,
    density: defaultDensity,
    fontSize: "default" as GlobalUserPreferences["fontSize"],
  }));
  const [systemDark, setSystemDark] = useState(false);

  useLayoutEffect(() => {
    const media = window.matchMedia(DARK_QUERY);
    const updateSystemTheme = () => setSystemDark(media.matches);
    const refreshPreferences = () => setPreferences(getGlobalUserPreferences());
    const unsubscribe = subscribeToGlobalPreferenceChanges(setPreferences);
    refreshPreferences();
    updateSystemTheme();
    media.addEventListener("change", updateSystemTheme);
    window.addEventListener("pageshow", refreshPreferences);
    document.documentElement.setAttribute("data-app-ready", "");
    return () => {
      unsubscribe();
      media.removeEventListener("change", updateSystemTheme);
      window.removeEventListener("pageshow", refreshPreferences);
      document.documentElement.removeAttribute("data-app-ready");
    };
  }, []);

  const mode = preferences.theme;
  const theme = mode === "system" ? (systemDark ? "dark" : "light") : mode;
  const setMode = (next: GlobalUserPreferences["theme"]) => {
    setGlobalUserPreferences({ theme: next });
  };
  return createElement(ControlledThemeProvider, {
    children,
    value: {
      theme,
      mode,
      density: preferences.density,
      fontSize: preferences.fontSize,
      setMode,
      setTheme: (next) => {
        if (next === "system" || next === "light" || next === "dark")
          setMode(next);
      },
      toggle: () => setMode(theme === "dark" ? "light" : "dark"),
      setDensity: (density) => setGlobalUserPreferences({ density }),
      setFontSize: (fontSize) => setGlobalUserPreferences({ fontSize }),
    },
  });
}

// ============================================================================
// Sidebar group preferences
// ============================================================================

type SidebarProps = Omit<
  ComponentProps<typeof ShellSidebarNav>,
  "closedGroupIds" | "onClosedGroupIdsChange"
> & { storageKeyPrefix: string };

/** Keep a portal's existing sidebar group state across reloads. */
export function PlatformSidebarNav({
  storageKeyPrefix,
  ...props
}: SidebarProps) {
  const storageKey = `${storageKeyPrefix}-groups-closed`;
  const [closedGroupIds, setClosedGroupIds] = useState<readonly string[]>([]);
  useLayoutEffect(() => {
    try {
      const value: unknown = JSON.parse(
        localStorage.getItem(storageKey) ?? "[]",
      );
      setClosedGroupIds(
        Array.isArray(value)
          ? value.filter((item): item is string => typeof item === "string")
          : [],
      );
    } catch {
      setClosedGroupIds([]);
    }
  }, [storageKey]);
  return createElement(ShellSidebarNav, {
    ...props,
    closedGroupIds,
    onClosedGroupIdsChange(ids) {
      setClosedGroupIds(ids);
      try {
        localStorage.setItem(storageKey, JSON.stringify(ids));
      } catch {
        // Group controls still work for the current page when storage is blocked.
      }
    },
  });
}
