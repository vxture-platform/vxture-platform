/**
 * Real hook/form integration with isolated identity and provider boundaries.
 * @package @vxture/accounts
 * @layer Presentation
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { act } from "react";
import { OidcLoginForm } from "./OidcLoginForm";
import { assert, fixture, flush, PROOF } from "./HumanCaptcha.browser";

declare global {
  interface Window {
    p7Login?: (input: { captchaToken?: string }) => Promise<unknown>;
  }
}

// ============================================================================
// Browser integration suite with deterministic provider and identity responses.
// ============================================================================
export async function runLoginTests() {
  const results: string[] = [];
  // Both ordering and duplicate submission are exercised against the real form.
  for (const scenario of [
    "normal",
    "close-first",
    "login-retry",
    "captcha-expired",
    "mfa-expired",
    "success-after-deadline",
  ]) {
    const closeFirst = scenario === "close-first";
    const f = await fixture();
    const originalNow = Date.now;
    let now = originalNow();
    Date.now = () => now;
    const submissions: { captchaToken?: string }[] = [];
    window.p7Login = async (input) => {
      submissions.push(input);
      if (scenario === "success-after-deadline") {
        now += 60_001;
        await act(async () => window.dispatchEvent(new Event("focus")));
        return { redirectTo: "#completed-sign-in" };
      }
      if (scenario === "login-retry" && submissions.length === 1)
        throw new Error("human_verification_failed");
      return {
        status: "mfa_required",
        mfaToken: "fixture",
        expiresInMs: 30_000,
        methods: ["totp"],
        enrollRequired: false,
        enrollFactor: null,
      };
    };
    try {
      await f.render(
        <OidcLoginForm
          realm="workforce"
          loginChallenge="fixture-challenge"
          expiresAt={now + 60_000}
        />,
      );
      await act(async () =>
        f.host.querySelector<HTMLButtonElement>("[data-mode=login]")!.click(),
      );
      await flush();
      // Form inputs are provided by a thin presentation stub, keeping hook and
      // login orchestration real without importing the complete design system.
      for (const [name, value] of [
        ["identifier", "operator"],
        ["password", "fixture-password"],
      ]) {
        const field = f.host.querySelector<HTMLInputElement>(
          `input[name=${name}]`,
        )!;
        await act(async () => {
          Object.getOwnPropertyDescriptor(
            HTMLInputElement.prototype,
            "value",
          )!.set!.call(field, value);
          field.dispatchEvent(new Event("input", { bubbles: true }));
        });
      }
      await act(async () =>
        f.host.querySelector<HTMLInputElement>("input[type=checkbox]")!.click(),
      );
      const form = f.host.querySelector("form")!;
      await act(async () => {
        form.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
      });
      const widget = f.widgets.at(-1)!;
      const verification = widget.captchaVerifyCallback("provider-param");
      if (scenario === "captcha-expired") {
        now += 60_001;
        await act(async () => window.dispatchEvent(new Event("focus")));
        await f.respond();
        await verification;
        assert(submissions.length === 0, "an expired proof cannot send login");
        assert(
          f.host.textContent?.includes("login_request_expired_title"),
          "an expired in-flight challenge must show a restart",
        );
        results.push("expiry during captcha prevents password submission");
        continue;
      }
      if (closeFirst) await act(async () => widget.onClose?.());
      await f.respond();
      await verification;
      await flush();
      if (scenario === "success-after-deadline") {
        assert(
          submissions.length === 1,
          "login was submitted once before expiry",
        );
        assert(
          window.location.hash === "#completed-sign-in",
          "a successful Auth response must still navigate",
        );
        window.history.replaceState(null, "", window.location.pathname);
        results.push(
          "a successful response delivered after the deadline still redirects",
        );
        continue;
      }
      if (scenario === "login-retry") {
        assert(
          f.host.textContent?.includes("human_verification_failed"),
          "login rejection must show a recoverable error",
        );
        assert(
          f.widgets.at(-1) !== widget,
          "rejected login needs a fresh proof ceremony",
        );
        await act(async () => {
          form.dispatchEvent(
            new Event("submit", { bubbles: true, cancelable: true }),
          );
        });
        const retryVerification = f.widgets
          .at(-1)!
          .captchaVerifyCallback("fresh-provider-param");
        await f.respond();
        await retryVerification;
        await flush();
      }
      assert(
        submissions.length === (scenario === "login-retry" ? 2 : 1),
        "verified popup must submit password login exactly once",
      );
      assert(
        submissions[0]!.captchaToken === PROOF,
        "login must use the server-issued proof",
      );
      assert(
        f.host.textContent?.includes("MFA continuation"),
        "workforce login must continue mandatory MFA",
      );
      if (scenario === "mfa-expired") {
        now += 30_001;
        await act(async () => window.dispatchEvent(new Event("focus")));
        assert(
          f.host.textContent?.includes("login_request_expired_title"),
          "an expired MFA challenge must show a restart",
        );
        assert(
          !f.host.textContent?.includes("MFA continuation"),
          "expired MFA must no longer accept input",
        );
        results.push("refocus replaces expired MFA with restart");
        continue;
      }
      results.push(
        scenario === "login-retry"
          ? "failed login displays error and fresh verification reaches MFA"
          : closeFirst
            ? "popup closes before response and login reaches MFA"
            : "valid password login reaches MFA with one proof",
      );
    } finally {
      Date.now = originalNow;
      delete window.p7Login;
      await f.close();
    }
  }
  {
    const f = await fixture();
    let submissions = 0;
    let finish: (() => void) | undefined;
    window.p7Login = () => {
      submissions++;
      return new Promise((resolve) => {
        finish = () =>
          resolve({
            status: "mfa_required",
            mfaToken: "fixture",
            methods: ["totp"],
          });
      });
    };
    try {
      await f.render(
        <OidcLoginForm realm="workforce" loginChallenge="fixture-challenge" />,
      );
      await act(async () =>
        f.host.querySelector<HTMLButtonElement>("[data-mode=login]")!.click(),
      );
      for (const [name, value] of [
        ["identifier", "operator"],
        ["password", "fixture-password"],
      ]) {
        const field = f.host.querySelector<HTMLInputElement>(
          `input[name=${name}]`,
        )!;
        await act(async () => {
          Object.getOwnPropertyDescriptor(
            HTMLInputElement.prototype,
            "value",
          )!.set!.call(field, value);
          field.dispatchEvent(new Event("input", { bubbles: true }));
        });
      }
      await act(async () =>
        f.host.querySelector<HTMLInputElement>("input[type=checkbox]")!.click(),
      );
      const form = f.host.querySelector("form")!;
      const submit = () =>
        form.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
      await act(async () => {
        submit();
        submit();
      });
      const verification = f.widgets
        .at(-1)!
        .captchaVerifyCallback("provider-param");
      await f.respond();
      await verification;
      await flush();
      await act(async () => {
        submit();
        submit();
      });
      assert(
        submissions === 1,
        "repeated submit during verification and login must send only one POST",
      );
      await act(async () => finish!());
      await flush();
      assert(
        f.host.textContent?.includes("MFA continuation"),
        "single attempt must reach MFA",
      );
      results.push(
        "synchronous duplicate submits and in-flight login remain one attempt",
      );
    } finally {
      delete window.p7Login;
      await f.close();
    }
  }
  return results;
}
