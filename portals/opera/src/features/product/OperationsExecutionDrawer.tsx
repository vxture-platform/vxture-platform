"use client";
/**
 * Execution profile configuration remains independent from product connection.
 * @package @vxture/opera
 * @layer Presentation
 * @category component
 * @author AI-Generated
 * @date 2026-11-30
 */
import { useRef, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import {
  Button,
  Checkbox,
  Drawer,
  NativeSelect,
  Textarea,
} from "@vxture/design-system";
import { useStepUp, isStepUpCancelled } from "@/features/stepup/StepUpProvider";
import { OperaApiError } from "@/lib/api";
import { FormField } from "./DetailForm";
import {
  operationsCostApi,
  type CostEnvironment,
  type ExecutionProfileView,
} from "./operations-cost.api";

// ============================================================================
// Stable command identity survives step-up and uncertain network responses.
// ============================================================================
/** @param props Explicit profile snapshot and product scope. @returns Audited execution profile form. */
export function OperationsExecutionDrawer({
  productId,
  environment,
  profile,
  onClose,
  onSaved,
}: {
  productId: string;
  environment: CostEnvironment;
  profile: ExecutionProfileView;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useTranslations("operationsCost");
  const [enabled, setEnabled] = useState(profile.enabled);
  const [audiences, setAudiences] = useState(profile.audiences);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const command = useRef<{ identity: string; key: string } | null>(null);
  const { runWithStepUp } = useStepUp();
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || conflict) return;
    const body = {
      enabled,
      audiences: [...audiences].sort(),
      reason: reason.trim(),
    };
    const identity = JSON.stringify(body);
    if (command.current?.identity !== identity)
      command.current = { identity, key: crypto.randomUUID() };
    setBusy(true);
    setError("");
    try {
      await runWithStepUp(() =>
        operationsCostApi.putProfile(productId, environment, body, {
          "If-Match": `"${profile.revision}"`,
          "Idempotency-Key": command.current!.key,
        }),
      );
      onSaved();
    } catch (cause) {
      if (!isStepUpCancelled(cause)) {
        const code = cause instanceof OperaApiError ? cause.code : undefined;
        if (code === "OPS_REVISION_MISMATCH") {
          setConflict(true);
          setError(t("revisionConflict"));
        } else if (code === "OPS_DURABLE_SESSION_REQUIRED")
          setError(t("durableRequired"));
        else if (code === "OPS_PROFILE_NOT_READY")
          setError(t("profileNotReady"));
        else setError(t("saveFailed"));
      }
    } finally {
      setBusy(false);
    }
  }
  return (
    <Drawer
      open
      width="lg"
      className="max-w-full"
      title={t("configureExecution")}
      footer={
        <>
          <Button
            type="submit"
            form="operations-execution-form"
            disabled={
              busy ||
              conflict ||
              !profile.client_id ||
              (enabled && !audiences.length)
            }
          >
            {t("save")}
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={onClose}
          >
            {t("close")}
          </Button>
        </>
      }
      onClose={busy ? () => undefined : onClose}
    >
      <form
        id="operations-execution-form"
        onSubmit={submit}
        className="flex min-w-0 flex-col gap-md"
      >
        <p className="break-words">
          {environment} · {profile.client_id ?? t("clientRequired")}
        </p>
        <p className="text-body-small text-muted-foreground">
          {t("executionProfileHint")}
        </p>
        <FormField id="operations-execution-enabled" label={t("subjectState")}>
          <NativeSelect
            id="operations-execution-enabled"
            value={enabled ? "on" : "off"}
            disabled={busy}
            onChange={(e) => setEnabled(e.target.value === "on")}
          >
            <option value="off">{t("disabled")}</option>
            <option value="on">{t("enabled")}</option>
          </NativeSelect>
        </FormField>
        <fieldset disabled={busy} className="flex flex-col gap-sm">
          <legend>{t("executionProviders")}</legend>
          {profile.providers.map((provider) => (
            <label key={provider.audience} className="flex items-center gap-sm">
              <Checkbox
                checked={audiences.includes(provider.audience)}
                disabled={
                  !provider.enabled && !audiences.includes(provider.audience)
                }
                onCheckedChange={(checked) =>
                  setAudiences((current) =>
                    checked === true
                      ? [...current, provider.audience]
                      : current.filter((a) => a !== provider.audience),
                  )
                }
              />
              {provider.audience} ·{" "}
              {t(provider.enabled ? "enabled" : "disabled")}
            </label>
          ))}
        </fieldset>
        <FormField id="operations-execution-reason" label={t("reason")}>
          <Textarea
            id="operations-execution-reason"
            required
            maxLength={500}
            value={reason}
            disabled={busy}
            onChange={(e) => setReason(e.target.value)}
          />
        </FormField>
        {error ? <p role="alert">{error}</p> : null}
      </form>
    </Drawer>
  );
}
