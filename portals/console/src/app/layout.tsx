/**
 * RootLayout - 根布局
 *
 * 职责：定义 HTML 结构、加载全局样式、挂载 PlatformPreferences。
 * locale 相关内容在 [locale]/layout.tsx 中处理。
 *
 * @package @vxture/console
 * @layer Presentation
 * @category Pages
 * @author AI-Generated
 * @date 2026-05-05
 */

import type { Metadata } from "next";
import type { ReactNode } from "react";
import { cookies } from "next/headers";
import { FullscreenProvider, BootSplash } from "@vxture/design-system";
import {
  PREFERENCE_CONSTANTS,
  THEME_CONSTANTS,
} from "@vxture/design-system/server";
import type { Density } from "@vxture/design-system";
import { DEFAULT_LOCALE } from "@vxture-platform/shared";
import type { Theme } from "@vxture-platform/shared";
import {
  PlatformPreferenceBootstrap,
  PlatformPreferences,
} from "@vxture/platform-browser/preferences";
import "@vxture/design-system/styles/fonts.css";
import "./globals.css";

export const metadata: Metadata = {
  title: "Vxture Console",
  description: "Unified management console for platform and tenant operations.",
};

export default async function RootLayout({
  children,
}: {
  children: ReactNode;
}) {
  const cookieStore = await cookies();
  const initialTheme = (cookieStore.get(THEME_CONSTANTS.COOKIE_KEY)?.value ??
    THEME_CONSTANTS.DEFAULT_THEME) as Theme;
  const densityCookie = cookieStore.get(
    PREFERENCE_CONSTANTS.DENSITY_COOKIE_KEY,
  )?.value;
  const initialDensity: Density =
    densityCookie === "compact" || densityCookie === "comfortable"
      ? densityCookie
      : "default";

  return (
    <html lang={DEFAULT_LOCALE} suppressHydrationWarning>
      <head>
        <PlatformPreferenceBootstrap />
        {/* Warm up the unpkg connection (DNS+TLS) before the render-blocking
            icon stylesheets below are requested. TODO(perf): self-host
            @phosphor-icons/web so these are not third-party render-blocking. */}
        <link rel="preconnect" href="https://unpkg.com" />
        <link
          rel="preconnect"
          href="https://unpkg.com"
          crossOrigin="anonymous"
        />
        {/* Phosphor icon font — Console templates design uses `ph ph-*` classes. */}
        <link
          rel="stylesheet"
          href="https://unpkg.com/@phosphor-icons/web@2.1.1/src/regular/style.css"
        />
        <link
          rel="stylesheet"
          href="https://unpkg.com/@phosphor-icons/web@2.1.1/src/bold/style.css"
        />
        <link
          rel="stylesheet"
          href="https://unpkg.com/@phosphor-icons/web@2.1.1/src/fill/style.css"
        />
      </head>
      <body>
        {/* Keep the splash visible until the portal has loaded its preferences. */}
        <BootSplash />
        <PlatformPreferences
          defaultMode={initialTheme}
          defaultDensity={initialDensity}
        >
          <FullscreenProvider defaultMode="native" defaultLockScroll={false}>
            {children}
          </FullscreenProvider>
        </PlatformPreferences>
      </body>
    </html>
  );
}
