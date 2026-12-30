"use client";

import { useEffect } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { buttonVariants } from "@vxture/design-system";
import { buildRpLoginUrl } from "@/api/console-bff";

/**
 * Sign-in entry. The Identity Platform centralizes the login surface at the IdP
 * (accounts.vxture.com), so console no longer renders its own credential form:
 * it redirects to the console-bff RP login endpoint, which 302s to the IdP
 * authorize page and on to the accounts login UI. On success the RP callback
 * sets the opaque session cookie and returns the browser to `next`.
 * See identity-platform-architecture.md §9.
 */
export default function SignInPage() {
  const params = useSearchParams();
  const t = useTranslations("login");
  const expired = params.get("reason") === "authorization_expired";

  useEffect(() => {
    if (expired) return;
    const next = params.get("next") || "/";
    const returnTo = new URL(next, window.location.origin).toString();
    window.location.assign(buildRpLoginUrl(returnTo));
  }, [expired, params]);

  if (expired) {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center gap-md p-lg text-center">
        <h1 className="text-heading-small">
          {t("authorization_expired_title")}
        </h1>
        <p className="text-body-small text-muted-foreground">
          {t("authorization_expired_detail")}
        </p>
        <a
          href={buildRpLoginUrl()}
          className={buttonVariants({ size: "action" })}
        >
          {t("restart_sign_in")}
        </a>
      </main>
    );
  }

  return (
    <main className="flex min-h-screen items-center justify-center">
      <p>{t("redirecting")}</p>
    </main>
  );
}
