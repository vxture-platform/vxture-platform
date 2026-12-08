"use client";

/**
 * Generic Office enrollment by product and release channel.
 * @package @vxture/opera
 * @layer Presentation
 * @category component
 * @author AI-Generated
 * @date 2026-12-06
 */
import { useEffect, useState } from "react";
import { Button, Input, NativeSelect, Section } from "@vxture/design-system";
import { api } from "@/lib/api";
import { isStepUpCancelled, useStepUp } from "@/features/stepup/StepUpProvider";
import { FieldGrid, FormField, SectionBody, ToggleRow } from "./DetailForm";
import {
  officeEnrollmentInput,
  type OfficeEnrollment,
} from "./office-integration";

// ============================================================================
// Read failure never becomes an empty enrollment or a guessed revision.
// ============================================================================
export function OfficeIntegrationSection({
  productId,
  canManage,
}: {
  readonly productId: string;
  readonly canManage: boolean;
}) {
  const [channel, setChannel] = useState("stable");
  const [value, setValue] = useState<OfficeEnrollment | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const { runWithStepUp } = useStepUp();
  const path = `/api/products/${productId}/office/${channel}`;
  useEffect(() => {
    let current = true;
    setValue(null);
    setError("");
    setMessage("");
    void api
      .get<OfficeEnrollment>(path)
      .then((loaded) => {
        if (current)
          setValue({
            ...loaded,
            downloadDomain:
              loaded.downloadDomain || loaded.registeredDomain || "",
          });
      })
      .catch((reason: unknown) => {
        if (current)
          setError(
            reason instanceof Error ? reason.message : "Office 登记读取失败",
          );
      });
    return () => {
      current = false;
    };
  }, [path, reload]);
  async function save() {
    if (!value || busy || !canManage) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const result = await runWithStepUp(() =>
        api.put<OfficeEnrollment>(path, officeEnrollmentInput(value)),
      );
      setValue(result);
      setMessage("登记已保存；实际编辑与保存需完成产品接入验收。");
    } catch (reason) {
      if (!isStepUpCancelled(reason))
        setError(
          reason instanceof Error ? reason.message : "Office 登记保存失败",
        );
    } finally {
      setBusy(false);
    }
  }
  return (
    <Section title="Office 接入" level={2}>
      <SectionBody>
        <FieldGrid>
          <FormField label="发布渠道" id="office-channel">
            <NativeSelect
              id="office-channel"
              value={channel}
              disabled={busy}
              onChange={(event) => setChannel(event.target.value)}
            >
              <option value="stable">Stable</option>
              <option value="beta">Beta</option>
              <option value="canary">Canary</option>
            </NativeSelect>
          </FormField>
          <FormField
            label="文档下载域名"
            id="office-domain"
            help="须与产品已登记的边缘域名一致；不包含协议或路径。"
          >
            <Input
              id="office-domain"
              value={value?.downloadDomain ?? ""}
              disabled={!value || !canManage || busy}
              onChange={(event) =>
                setValue((before) =>
                  before
                    ? { ...before, downloadDomain: event.target.value }
                    : before,
                )
              }
            />
          </FormField>
        </FieldGrid>
        <ToggleRow
          id="office-enabled"
          label="启用此渠道 Office 接入"
          checked={value?.enabled ?? false}
          disabled={!value || !canManage || busy}
          onChange={(enabled) =>
            setValue((before) => (before ? { ...before, enabled } : before))
          }
        />
        {error ? <p role="alert">{error}</p> : null}
        {message ? <p role="status">{message}</p> : null}
        <div className="flex gap-sm">
          {canManage ? (
            <Button
              type="button"
              disabled={!value || busy}
              onClick={() => void save()}
            >
              {busy ? "保存中…" : "保存 Office 登记"}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => setReload((before) => before + 1)}
          >
            重新读取
          </Button>
        </div>
      </SectionBody>
    </Section>
  );
}
