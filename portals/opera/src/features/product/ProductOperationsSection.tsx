"use client";

/**
 * Product operations personnel configuration and explicit owner recovery.
 * @package @vxture/opera
 * @layer Presentation
 * @category component
 * @author AI-Generated
 * @date 2026-11-29
 */
import { useCallback, useEffect, useState } from "react";
import {
  Button,
  Input,
  NativeSelect,
  Section,
  Textarea,
} from "@vxture/design-system";
import { api, OperaApiError } from "@/lib/api";
import { isStepUpCancelled, useStepUp } from "@/features/stepup/StepUpProvider";
import { FormField, SectionBody } from "./DetailForm";
import { useOperatorSession } from "@/features/session/SessionProvider";

// ============================================================================
// Transport projections; business roles remain owned by the product.
// ============================================================================
interface Member {
  subject: string;
  display_name: string | null;
  role: "owner" | "member";
  effective: boolean;
}
interface View {
  revision: string;
  enabled: boolean;
  owner_missing: boolean;
  owner_count: number;
  items: Member[];
}
const ERROR_MESSAGES: Record<string, string> = {
  OPERATIONS_LAST_OWNER:
    "不能移除最后一名有效 owner，请先添加或转交给另一位员工。",
  OPERATIONS_OWNER_REQUIRED: "启用前至少配置一名有效 owner，建议配置两名。",
  OPERATIONS_REVISION_CONFLICT: "配置已被其他人更新，请重新读取后再操作。",
  OPERATIONS_RECOVERY_DENIED: "当前仍有有效 owner，请使用正常授权操作。",
  OPERATIONS_EMPLOYEE_NOT_ACTIVE: "该员工已停用或不可授权，请重新查询。",
};

/** @param props Product identity and governance capability. @returns Personnel configuration panel. */
export function ProductOperationsSection({
  productId,
  canManage,
}: {
  productId: string;
  canManage: boolean;
}) {
  const [view, setView] = useState<View | null>(null);
  const [error, setError] = useState("");
  const [identifier, setIdentifier] = useState("");
  const [target, setTarget] = useState<{
    subject: string;
    display_name: string | null;
  } | null>(null);
  const [role, setRole] = useState<"owner" | "member">("owner");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const { runWithStepUp } = useStepUp();
  const { operator } = useOperatorSession();
  const reload = useCallback(async () => {
    try {
      setView(await api.get<View>(`/api/products/${productId}/operations`));
      setError("");
    } catch {
      setError("运营授权读取失败，请重试。");
    }
  }, [productId]);
  useEffect(() => {
    void reload();
  }, [reload]);

  async function resolve() {
    setBusy(true);
    setError("");
    setTarget(null);
    try {
      const result = await api.post<{
        items: { subject: string; display_name: string | null }[];
      }>("/api/workforce/resolve", { identifier });
      setTarget(result.items[0] ?? null);
      if (!result.items.length)
        setError("未找到可授权的在职员工，请使用准确的员工账号。");
    } catch {
      setError("员工查询失败，请重试。");
    } finally {
      setBusy(false);
    }
  }

  async function mutate(action: string, fields: Record<string, unknown>) {
    if (!view || !reason.trim()) {
      setError("请填写本次操作原因。");
      return;
    }
    setBusy(true);
    setError("");
    const headers = {
      "If-Match": `"${view.revision}"`,
      "Idempotency-Key": crypto.randomUUID(),
    };
    const body = { ...fields, reason: reason.trim() };
    try {
      const result = await runWithStepUp(() =>
        api.postWithHeaders<View>(
          `/api/products/${productId}/operations/${action}`,
          body,
          headers,
        ),
      );
      setView(result);
      setReason("");
    } catch (cause) {
      if (!isStepUpCancelled(cause))
        setError(
          cause instanceof OperaApiError
            ? (ERROR_MESSAGES[cause.code ?? ""] ??
                "操作未完成，请重新读取配置后重试。")
            : "操作未完成，请重试。",
        );
    } finally {
      setBusy(false);
    }
  }

  // ==========================================================================
  // Independent save actions never submit the enclosing product details form.
  // ==========================================================================
  return (
    <Section title="产品运营授权" level={2}>
      <SectionBody>
        <div className="flex flex-col gap-md">
          <p className="text-body-small text-muted-foreground">
            owner 管理产品运营人员，member
            获得运营入口准入；具体业务角色由产品配置。
            所有发布渠道共用此产品授权，superadmin 也需显式授权。
          </p>
          {error ? <p role="alert">{error}</p> : null}
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            className="self-start"
            onClick={() => void reload()}
          >
            重新读取
          </Button>
          {view ? (
            <>
              <p>
                运营入口：{view.enabled ? "已启用" : "未启用"}；有效 owner：
                {view.owner_count} 人。
              </p>
              {view.owner_count < 2 ? (
                <p className="text-body-small text-muted-foreground">
                  {view.owner_missing
                    ? "缺少有效 owner，运营访问已被拒绝，可配置首位 owner 或执行恢复。"
                    : "建议配置至少两名 owner，避免人员变动导致无人管理。"}
                </p>
              ) : null}
              {view.items.length ? (
                <ul className="flex flex-col gap-sm">
                  {view.items.map((member) => (
                    <li
                      key={member.subject}
                      className="flex flex-wrap items-center gap-sm"
                    >
                      <span>
                        {member.display_name ?? "未设置姓名"} · {member.role} ·{" "}
                        {member.effective ? "有效" : "员工已停用"}
                      </span>
                      {canManage ? (
                        <Button
                          type="button"
                          variant="outline"
                          disabled={busy}
                          onClick={() =>
                            void mutate("revoke", { subject: member.subject })
                          }
                        >
                          撤销授权
                        </Button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : (
                <p>尚未配置运营人员。</p>
              )}
              {canManage ? (
                <>
                  <FormField id="operations-reason" label="操作原因" required>
                    <Textarea
                      id="operations-reason"
                      value={reason}
                      maxLength={500}
                      rows={2}
                      onChange={(event) => setReason(event.target.value)}
                      disabled={busy}
                    />
                  </FormField>
                  <FormField id="operations-employee" label="员工账号">
                    <Input
                      id="operations-employee"
                      value={identifier}
                      disabled={busy}
                      onChange={(event) => {
                        setIdentifier(event.target.value);
                        setTarget(null);
                      }}
                    />
                  </FormField>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy || !identifier.trim()}
                    className="self-start"
                    onClick={() => void resolve()}
                  >
                    查询员工
                  </Button>
                  {target ? (
                    <p>
                      已选员工：{target.display_name ?? "未设置姓名"}（
                      {identifier}）
                    </p>
                  ) : null}
                  <FormField id="operations-role" label="产品运营身份">
                    <NativeSelect
                      id="operations-role"
                      value={role}
                      disabled={busy}
                      onChange={(event) =>
                        setRole(event.target.value as "owner" | "member")
                      }
                    >
                      <option value="owner">owner</option>
                      <option value="member">member</option>
                    </NativeSelect>
                  </FormField>
                  <div className="flex flex-wrap gap-sm">
                    <Button
                      type="button"
                      disabled={busy || !target || !reason.trim()}
                      onClick={() =>
                        target &&
                        void mutate("grant", { subject: target.subject, role })
                      }
                    >
                      保存授权
                    </Button>
                    {view.items.some(
                      (member) =>
                        member.subject === operator?.sub &&
                        member.role === "owner" &&
                        member.effective,
                    ) ? (
                      <Button
                        type="button"
                        variant="outline"
                        disabled={
                          busy ||
                          !target ||
                          target.subject === operator?.sub ||
                          !reason.trim()
                        }
                        onClick={() =>
                          target &&
                          void mutate("transfer", {
                            subject: target.subject,
                            previous_owner_role: "member",
                          })
                        }
                      >
                        转交我的 owner 并保留 member
                      </Button>
                    ) : null}
                    {view.owner_missing ? (
                      <Button
                        type="button"
                        variant="outline"
                        disabled={busy || !target || !reason.trim()}
                        onClick={() =>
                          target &&
                          void mutate("recover", { subject: target.subject })
                        }
                      >
                        恢复产品 owner
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      variant="outline"
                      disabled={busy || !reason.trim()}
                      onClick={() =>
                        void mutate("configure", { enabled: !view.enabled })
                      }
                    >
                      {view.enabled ? "停用运营入口" : "启用运营入口"}
                    </Button>
                  </div>
                </>
              ) : null}
            </>
          ) : null}
        </div>
      </SectionBody>
    </Section>
  );
}
