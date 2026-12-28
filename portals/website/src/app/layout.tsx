/**
 * RootLayout - 根布局
 *
 * 职责：
 * - 定义基础 HTML 结构（<html>、<body>）
 * - 加载全局字体
 * - 配置元数据
 * - 挂载 PlatformPreferences，统一管理全站主题
 * - 挂载 FullscreenProvider，统一管理全站全屏状态
 * - 不依赖 locale 的全局配置
 *
 * 注意：next-intl Provider 和其他依赖 locale 的内容应该在 [locale]/layout.tsx 中
 *
 * @package @vxture/website
 * @layer Presentation
 * @category Pages
 * @author AI-Generated
 * @date 2026-03-18
 */

import type { Metadata } from "next";
import { BootSplash, FullscreenProvider } from "@vxture/design-system";
import { THEME_CONSTANTS } from "@vxture/design-system/server";
import { DEFAULT_LOCALE, BRAND_NAME } from "@vxture-platform/shared";
import {
  PlatformPreferenceBootstrap,
  PlatformPreferences,
} from "@vxture/platform-browser/preferences";
import "@vxture/design-system/styles/fonts.css";
import "./globals.css";

export const metadata: Metadata = {
  /* 根 layout 的静态 metadata:各语言路由下会被 `buildMetadata` 覆盖,
     但**根路径与静态资源仍用它**——漏改这一处的症状就是 tab 上还挂着旧名。 */
  title: BRAND_NAME,
  description: "AI-based virtual nature exploration platform",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // No cookies()/headers() in the root layout: reading the theme/density cookie
  // opted every route — including the static marketing pages — into dynamic SSR.
  // The platform bootstrap applies browser preferences before first paint.
  return (
    // The preference bootstrap sets document classes before hydration.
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
        {/* Phosphor icon font — user panel uses ph ph-* classes. */}
        <link
          rel="stylesheet"
          href="https://unpkg.com/@phosphor-icons/web@2.1.1/src/regular/style.css"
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
          defaultMode={THEME_CONSTANTS.DEFAULT_THEME}
          defaultDensity="default"
        >
          {/* FullscreenProvider 管理全站全屏状态，默认 pseudo 模式 */}
          <FullscreenProvider defaultMode="native" defaultLockScroll={false}>
            {children}
          </FullscreenProvider>
        </PlatformPreferences>
      </body>
    </html>
  );
}
