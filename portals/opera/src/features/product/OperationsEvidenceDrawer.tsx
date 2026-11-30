"use client";
/**
 * Independent operator review of supplier evidence before reporter cost posting.
 * @package @vxture/opera
 * @layer Presentation
 * @category component
 * @author AI-Generated
 * @date 2026-11-30
 */
import { useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import {
  Button,
  Drawer,
  Input,
  NativeSelect,
  Textarea,
} from "@vxture/design-system";
import { useStepUp, isStepUpCancelled } from "@/features/stepup/StepUpProvider";
import {
  operationsCostApi,
  type CostEnvironment,
  type OperationsUsageDetailView,
} from "./operations-cost.api";

// ============================================================================
// The source stays in the receipt store; only its immutable reference is recorded.
// ============================================================================
/** @param props Scope and durable supplier call. @returns Evidence review form. */
export function OperationsEvidenceDrawer({
  productId,
  environment,
  record,
  onClose,
}: {
  productId: string;
  environment: CostEnvironment;
  record: OperationsUsageDetailView;
  onClose: () => void;
}) {
  const t = useTranslations("operationsCost.evidence");
  const [receipt, setReceipt] = useState(""),
    [currency, setCurrency] = useState("USD"),
    [amount, setAmount] = useState("");
  const [source, setSource] = useState(""),
    [digest, setDigest] = useState(""),
    [reason, setReason] = useState("");
  const [billing, setBilling] = useState("charged"),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(false),
    [saved, setSaved] = useState(false);
  const { runWithStepUp } = useStepUp();
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || saved) return;
    setBusy(true);
    setError(false);
    try {
      await runWithStepUp(() =>
        operationsCostApi.verifyEvidence(productId, environment, {
          receipt_ref: receipt.trim(),
          reservation_id: record.reservation_id,
          provider_request_id: record.provider_request_id,
          billing_status: billing,
          currency,
          amount: billing === "not_charged" ? "0" : amount,
          source_uri: source.trim(),
          source_sha256: digest.trim(),
          reason: reason.trim(),
        }),
      );
      setSaved(true);
    } catch (cause) {
      if (!isStepUpCancelled(cause)) setError(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Drawer
      open
      width="lg"
      className="max-w-full"
      title={t("title")}
      footer={
        saved ? undefined : (
          <Button type="submit" form="operations-evidence-form" disabled={busy}>
            {t("verify")}
          </Button>
        )
      }
      onClose={busy ? () => undefined : onClose}
    >
      <form
        id="operations-evidence-form"
        className="flex min-w-0 flex-col gap-md"
        onSubmit={submit}
      >
        <p>{t("hint")}</p>
        <p className="break-words">
          {record.reporter} · {record.provider_request_id}
        </p>
        {saved ? (
          <p role="status">{t("saved", { receipt })}</p>
        ) : (
          <>
            <label className="flex flex-col gap-xs">
              {t("receipt")}
              <Input
                required
                maxLength={128}
                value={receipt}
                disabled={busy}
                onChange={(e) => setReceipt(e.target.value)}
              />
            </label>
            <label className="flex flex-col gap-xs">
              {t("billing")}
              <NativeSelect
                value={billing}
                disabled={busy}
                onChange={(e) => setBilling(e.target.value)}
              >
                <option value="charged">{t("charged")}</option>
                <option value="not_charged">{t("notCharged")}</option>
              </NativeSelect>
            </label>
            <label className="flex flex-col gap-xs">
              {t("currency")}
              <Input
                required
                pattern="[A-Z]{3}"
                maxLength={3}
                value={currency}
                disabled={busy}
                onChange={(e) => setCurrency(e.target.value.toUpperCase())}
              />
            </label>
            {billing === "charged" ? (
              <label className="flex flex-col gap-xs">
                {t("amount")}
                <Input
                  required
                  inputMode="decimal"
                  pattern="(0|[1-9][0-9]{0,17})(\.[0-9]{1,6})?"
                  value={amount}
                  disabled={busy}
                  onChange={(e) => setAmount(e.target.value)}
                />
              </label>
            ) : null}
            <label className="flex flex-col gap-xs">
              {t("source")}
              <Input
                required
                type="url"
                maxLength={2048}
                value={source}
                disabled={busy}
                onChange={(e) => setSource(e.target.value)}
              />
            </label>
            <label className="flex flex-col gap-xs">
              {t("digest")}
              <Input
                required
                pattern="[a-f0-9]{64}"
                maxLength={64}
                value={digest}
                disabled={busy}
                onChange={(e) => setDigest(e.target.value)}
              />
            </label>
            <label className="flex flex-col gap-xs">
              {t("reason")}
              <Textarea
                required
                maxLength={500}
                value={reason}
                disabled={busy}
                onChange={(e) => setReason(e.target.value)}
              />
            </label>
            {error ? <p role="alert">{t("failed")}</p> : null}
          </>
        )}
      </form>
    </Drawer>
  );
}
