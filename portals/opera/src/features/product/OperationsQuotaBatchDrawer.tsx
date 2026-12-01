"use client";
/**
 * Explicit quota templates with review and atomic save in a dedicated drawer.
 * @package @vxture/opera
 * @layer Presentation
 * @category component
 * @author AI-Generated
 * @date 2026-12-01
 */
import { useRef, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import {
  Button,
  Drawer,
  Input,
  NativeSelect,
  Textarea,
} from "@vxture/design-system";
import { useStepUp, isStepUpCancelled } from "@/features/stepup/StepUpProvider";
import { OperaApiError } from "@/lib/api";
import {
  operationsCostApi,
  type CostEnvironment,
  type CostQuotaView,
  type QuotaBatchInput,
  type QuotaBatchPreview,
} from "./operations-cost.api";

// ============================================================================
// Templates populate a draft; no quota is created until an explicit reviewed save.
// ============================================================================
/** @param props Current product resource revisions. @returns Independent batch configuration drawer. */
export function OperationsQuotaBatchDrawer({
  productId,
  environment,
  quotas,
  onClose,
  onSaved,
}: {
  productId: string;
  environment: CostEnvironment;
  quotas: CostQuotaView[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useTranslations("operationsCost");
  const hard = quotas.filter((q) => q.quota_policy !== "observe");
  const [values, setValues] = useState<
    Record<string, { limit: string; period: "none" | "day" | "month" }>
  >(
    Object.fromEntries(
      hard.map((q) => [
        q.metric,
        {
          limit: "",
          period:
            q.kind === "gauge" ? "none" : (q.configuration?.period ?? "month"),
        },
      ]),
    ),
  );
  const [reason, setReason] = useState("");
  const [preview, setPreview] = useState<QuotaBatchPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const command = useRef<{ identity: string; key: string } | null>(null);
  const { runWithStepUp } = useStepUp();
  function failure(cause: unknown) {
    if (isStepUpCancelled(cause)) return;
    setError(
      t(
        cause instanceof OperaApiError && cause.code === "OPS_REVISION_MISMATCH"
          ? "revisionConflict"
          : "saveFailed",
      ),
    );
  }
  async function copyTemplate() {
    setBusy(true);
    setError("");
    try {
      const source = await operationsCostApi.quotas(
        productId,
        environment === "stable" ? "beta" : "stable",
      );
      setValues(
        Object.fromEntries(
          hard.map((q) => {
            const configured = source.find(
              (s) => s.metric === q.metric,
            )?.configuration;
            return [
              q.metric,
              {
                limit: configured?.limit ?? "",
                period:
                  q.kind === "gauge" ? "none" : (configured?.period ?? "month"),
              },
            ];
          }),
        ),
      );
      setPreview(null);
    } catch (cause) {
      failure(cause);
    } finally {
      setBusy(false);
    }
  }
  async function review(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const body: QuotaBatchInput = {
      reason: reason.trim(),
      entries: hard
        .filter((q) => values[q.metric]?.limit !== "")
        .map((q) => ({
          metric: q.metric,
          revision: q.revision,
          limit: values[q.metric]!.limit,
          period: values[q.metric]!.period,
          effective_from: "immediate",
        })),
    };
    if (!body.entries.length) {
      setError(t("batchEmpty"));
      return;
    }
    setBusy(true);
    setError("");
    try {
      setPreview(
        await operationsCostApi.previewQuotaBatch(productId, environment, body),
      );
    } catch (cause) {
      failure(cause);
    } finally {
      setBusy(false);
    }
  }
  async function save() {
    if (!preview || busy) return;
    const body: QuotaBatchInput = {
      reason: preview.reason,
      entries: preview.entries.map(
        ({ metric, revision, limit, period, effective_from }) => ({
          metric,
          revision,
          limit,
          period,
          effective_from,
        }),
      ),
    };
    const identity = JSON.stringify(body);
    if (command.current?.identity !== identity)
      command.current = { identity, key: crypto.randomUUID() };
    setBusy(true);
    setError("");
    try {
      await runWithStepUp(() =>
        operationsCostApi.putQuotaBatch(productId, environment, body, {
          "If-Match": `"${preview.subject_revision}"`,
          "Idempotency-Key": command.current!.key,
        }),
      );
      onSaved();
    } catch (cause) {
      failure(cause);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Drawer
      open
      width="lg"
      title={t("batchTitle")}
      onClose={busy ? () => undefined : onClose}
      footer={
        <>
          {preview ? (
            <>
              <Button type="button" disabled={busy} onClick={() => void save()}>
                {t("batchConfirm")}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => setPreview(null)}
              >
                {t("batchBack")}
              </Button>
            </>
          ) : (
            <Button form="operations-quota-batch" type="submit" disabled={busy}>
              {t("batchPreview")}
            </Button>
          )}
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
      <p>
        {environment} · {t("batchHint")}
      </p>
      {preview ? (
        <div className="flex flex-col gap-md" role="status">
          <p>{t("batchReviewHint")}</p>
          <ul>
            {preview.entries.map((e) => (
              <li key={e.metric} className="break-words">
                <p>
                  {e.metric} {e.unit ? `(${e.unit})` : ""} ·{" "}
                  {e.previous?.limit ?? t("notConfigured")} → {e.limit} ·{" "}
                  {t(`periods.${e.period}`)}
                </p>
                <p>{t("batchEffective", { at: e.effective_at })}</p>
              </li>
            ))}
          </ul>
          <p className="break-words">{preview.reason}</p>
        </div>
      ) : (
        <form
          id="operations-quota-batch"
          onSubmit={review}
          className="flex min-w-0 flex-col gap-md"
        >
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => void copyTemplate()}
          >
            {t("batchCopy", {
              environment: environment === "stable" ? "beta" : "stable",
            })}
          </Button>
          {hard.map((q) => (
            <fieldset
              key={q.metric}
              disabled={busy}
              className="flex min-w-0 flex-col gap-sm"
            >
              <legend className="break-words">
                {q.metric} {q.unit ? `(${q.unit})` : ""}
              </legend>
              <p>
                {t("batchCurrent", {
                  value: q.configuration?.limit ?? t("notConfigured"),
                })}
              </p>
              <Input
                aria-label={`${q.metric} ${t("batchLimit")}`}
                inputMode="decimal"
                value={values[q.metric]!.limit}
                onChange={(e) =>
                  setValues((v) => ({
                    ...v,
                    [q.metric]: { ...v[q.metric]!, limit: e.target.value },
                  }))
                }
              />
              <NativeSelect
                aria-label={`${q.metric} ${t("batchPeriod")}`}
                value={values[q.metric]!.period}
                disabled={q.kind === "gauge"}
                onChange={(e) =>
                  setValues((v) => ({
                    ...v,
                    [q.metric]: {
                      ...v[q.metric]!,
                      period: e.target.value as "none" | "day" | "month",
                    },
                  }))
                }
              >
                <option value="none">{t("periods.none")}</option>
                <option value="day">{t("periods.day")}</option>
                <option value="month">{t("periods.month")}</option>
              </NativeSelect>
            </fieldset>
          ))}
          <label htmlFor="batch-reason">{t("reason")}</label>
          <Textarea
            id="batch-reason"
            required
            maxLength={500}
            disabled={busy}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </form>
      )}
      {error ? <p role="alert">{error}</p> : null}
    </Drawer>
  );
}
