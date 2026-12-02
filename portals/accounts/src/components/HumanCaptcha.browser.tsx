/**
 * Browser regression cases for the real captcha hook and widget lifecycle.
 * @package @vxture/accounts
 * @layer Presentation
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { useHumanCaptcha } from "./HumanCaptcha";

type Widget = Parameters<NonNullable<Window["initAliyunCaptcha"]>>[0];
export const PROOF = "12345678-1234-4234-8234-123456789abc";
export function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
export async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

// ============================================================================
// Isolated provider fixture: no provider SDK or production requests are made.
// ============================================================================
export async function fixture() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const widgets: Widget[] = [];
  const requests: string[] = [];
  const longTimers: (() => void)[] = [];
  const originalSetTimeout = window.setTimeout;
  window.setTimeout = ((
    handler: TimerHandler,
    timeout?: number,
    ...args: unknown[]
  ) => {
    if ((timeout ?? 0) >= 100000 && typeof handler === "function")
      longTimers.push(() => handler(...args));
    return originalSetTimeout(handler, timeout, ...args);
  }) as typeof window.setTimeout;
  let resolveProof: ((value: Response) => void) | undefined;
  const originalFetch = window.fetch;
  window.fetch = async (input, init) => {
    const url = String(input);
    requests.push(url);
    if (url.includes("/auth/captcha/config"))
      return Response.json({
        enabled: true,
        sceneId: "test-scene",
        prefix: "test",
        region: "cn",
      });
    if (url.endsWith("/auth/captcha/verify")) {
      assert(
        JSON.parse(String(init?.body)).realm,
        "server verification needs a realm",
      );
      return new Promise<Response>((resolve) => {
        resolveProof = resolve;
      });
    }
    throw new Error("Unexpected network request");
  };
  window.initAliyunCaptcha = (options) => {
    widgets.push(options);
    options.getInstance({ destroyCaptcha() {} });
  };
  return {
    host,
    root,
    widgets,
    requests,
    async expire() {
      assert(longTimers.length, "expected ceremony/proof timer");
      await act(async () => longTimers.at(-1)!());
      await flush();
    },
    async render(node: React.ReactNode) {
      await act(async () => {
        root.render(node);
      });
      await flush();
    },
    async respond(ok = true) {
      assert(resolveProof, "expected provider verification request");
      await act(async () => {
        resolveProof?.(
          ok
            ? Response.json({ token: PROOF, expiresIn: 120 })
            : new Response(null, { status: 401 }),
        );
      });
      await flush();
    },
    async close() {
      await act(async () => root.unmount());
      host.remove();
      window.fetch = originalFetch;
      window.setTimeout = originalSetTimeout;
      delete window.initAliyunCaptcha;
    },
  };
}

// ============================================================================
// Exported browser suite, executed by scripts/tests/accounts-captcha.mjs.
// ============================================================================
export async function runCaptchaTests() {
  const results: string[] = [];
  for (const closeDuringVerification of [false, true]) {
    const f = await fixture();
    let hook: ReturnType<typeof useHumanCaptcha> | undefined;
    function Harness() {
      hook = useHumanCaptcha("workforce", true);
      return hook.node;
    }
    try {
      await f.render(<Harness />);
      let pending: Promise<string | null> | undefined;
      await act(async () => {
        pending = hook!.verify();
      });
      const widget = f.widgets.at(-1)!;
      const verification = widget.captchaVerifyCallback("test-provider-param");
      if (closeDuringVerification) await act(async () => widget.onClose?.());
      await f.respond();
      await verification;
      assert(
        (await pending) === PROOF,
        "popup close during provider verification must not discard a valid proof",
      );
      assert(
        (await hook!.verify()) === null,
        "delivered proof must not be available to a second action",
      );
      assert(
        (await widget.captchaVerifyCallback("replay")).captchaResult === true &&
          f.requests.filter((url) => url.endsWith("/auth/captcha/verify"))
            .length === 1,
        "completed SDK callback must reuse success without minting a second proof",
      );
      results.push(
        closeDuringVerification
          ? "close-before-response continues pending action"
          : "valid proof resolves pending action",
      );
    } finally {
      await f.close();
    }
  }
  {
    const f = await fixture();
    let hook: ReturnType<typeof useHumanCaptcha> | undefined;
    function Harness() {
      hook = useHumanCaptcha("workforce", true);
      return hook.node;
    }
    try {
      await f.render(<Harness />);
      let pending: Promise<string | null> | undefined;
      await act(async () => {
        pending = hook!.verify();
      });
      const old = f.widgets.at(-1)!;
      await act(async () => old.onClose?.());
      assert(
        (await pending) === null,
        "closing an unsolved popup must cancel the action",
      );
      await flush();
      assert(f.widgets.length === 2, "cancel must initialize a fresh ceremony");
      assert(
        (await old.captchaVerifyCallback("late")).captchaResult === false,
        "late cancelled widget must not verify",
      );
      results.push("cancel creates fresh ceremony and rejects stale callback");
    } finally {
      await f.close();
    }
  }
  for (const scenario of [
    "provider-failure",
    "challenge-timeout",
    "proof-expiry",
    "realm-change",
  ] as const) {
    const f = await fixture();
    let hook: ReturnType<typeof useHumanCaptcha> | undefined;
    function Harness({
      realm = "workforce",
    }: {
      realm?: "customer" | "workforce";
    }) {
      hook = useHumanCaptcha(realm, true);
      return hook.node;
    }
    try {
      await f.render(<Harness />);
      const widget = f.widgets.at(-1)!;
      if (scenario === "challenge-timeout") {
        let pending: Promise<string | null> | undefined;
        await act(async () => {
          pending = hook!.verify();
        });
        await f.expire();
        assert(
          (await pending) === null,
          "timed-out challenge must resolve without submission",
        );
        assert(f.widgets.length === 2, "timed-out ceremony must be replaced");
      } else {
        const verification = widget.captchaVerifyCallback("provider-param");
        await f.respond(scenario !== "provider-failure");
        await verification;
        await flush();
        if (scenario === "provider-failure") {
          assert(
            hook!.token === "" && !hook!.ready,
            "provider rejection must not yield a proof",
          );
          assert(
            f.widgets.length === 1,
            "provider challenge remains retryable",
          );
        } else if (scenario === "proof-expiry") {
          assert(
            hook!.token === PROOF,
            "standalone verification should retain unconsumed proof",
          );
          await f.expire();
          assert(
            (await hook!.verify()) === null,
            "expired proof cannot be used",
          );
        } else {
          await f.render(<Harness realm="customer" />);
          assert(
            hook!.token === "",
            "realm change must discard previous realm proof",
          );
          assert(
            (await widget.captchaVerifyCallback("late")).captchaResult ===
              false,
            "old realm widget must not verify",
          );
        }
      }
      results.push(scenario);
    } finally {
      await f.close();
    }
  }
  return results;
}
