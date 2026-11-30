"use client";
/**
 * Independent storage maintenance authority configuration.
 * @package @vxture/opera
 * @layer Presentation
 * @category component
 * @author AI-Generated
 * @date 2026-11-30
 */
import { useRef, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { Button, Drawer, NativeSelect } from "@vxture/design-system";
import { OperaApiError } from "@/lib/api";
import { isStepUpCancelled, useStepUp } from "@/features/stepup/StepUpProvider";
import { FormField } from "./DetailForm";
import {
  operationsCostApi,
  type CostEnvironment,
  type MeteringProfileView,
} from "./operations-cost.api";

// ============================================================================
// Command identity survives step-up and retries; conflicts require a fresh read.
// ============================================================================
/** @param props Product scope and maintenance snapshot. @returns Separate maintenance drawer. */
export function OperationsMeteringDrawer({
  productId,
  environment,
  profile,
  onClose,
  onSaved,
}: {
  productId: string;
  environment: CostEnvironment;
  profile: MeteringProfileView;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useTranslations("operationsCost");
  const { runWithStepUp } = useStepUp();
  const [enabled, setEnabled] = useState(profile.enabled);
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [error, setError] = useState("");
  const command = useRef<{ identity: string; key: string } | null>(null);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || conflict) return;
    const body = { enabled, metrics: ["storage.bytes"] as ["storage.bytes"] };
    const identity = JSON.stringify({ body, revision: profile.revision });
    if (command.current?.identity !== identity)
      command.current = { identity, key: crypto.randomUUID() };
    const headers = {
      "If-Match": `"${profile.revision}"`,
      "Idempotency-Key": command.current.key,
    };
    setBusy(true);
    setError("");
    try {
      await runWithStepUp(() =>
        operationsCostApi.putMeteringProfile(
          productId,
          environment,
          body,
          headers,
        ),
      );
      onSaved();
    } catch (cause) {
      if (!isStepUpCancelled(cause)) {
        const code = cause instanceof OperaApiError ? cause.code : undefined;
        if (code === "REVISION_CONFLICT") {
          setConflict(true);
          setError(t("revisionConflict"));
        } else if (code === "IDEMPOTENCY_CONFLICT")
          setError(t("commandConflict"));
        else setError(t("saveFailed"));
      }
    } finally {
      setBusy(false);
    }
  }

  // ==========================================================================
  // This profile grants no employee role or supplier execution authority.
  // ==========================================================================
  return (
    <Drawer
      open
      width="lg"
      className="max-w-full"
      title={t("configureMetering")}
      description={`${environment} · storage.bytes`}
      closeLabel={t("close")}
      onClose={busy ? () => undefined : onClose}
      footer={
        <>
          <Button
            type="submit"
            form="operations-metering-form"
            disabled={busy || conflict}
          >
            {t(busy ? "saving" : "save")}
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
    >
      <form
        id="operations-metering-form"
        onSubmit={submit}
        className="flex min-w-0 flex-col gap-md"
      >
        <p className="text-body-small text-muted-foreground">
          {t("meteringHint")}
        </p>
        <FormField id="operations-metering-enabled" label={t("meteringState")}>
          <NativeSelect
            id="operations-metering-enabled"
            value={enabled ? "on" : "off"}
            disabled={busy || conflict}
            onChange={(e) => setEnabled(e.target.value === "on")}
          >
            <option value="off">{t("disabled")}</option>
            <option value="on">{t("enabled")}</option>
          </NativeSelect>
        </FormField>
        {error ? <p role="alert">{error}</p> : null}
      </form>
    </Drawer>
  );
}
