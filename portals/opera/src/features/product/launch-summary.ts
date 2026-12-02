/**
 * Derive launch-check progress from required evidence, independently of release state.
 * @package @vxture/opera
 * @layer Presentation
 * @category Features - Product
 * @author AI-Generated
 * @date 2026-12-01
 */
import { CHECKLIST_STAGES, type ChecklistStage } from "./lifecycle";

export interface LaunchSummaryRow {
  stage: ChecklistStage;
  required: boolean;
  status: "pass" | "fail" | "pending" | "unchecked" | "probing" | "skipped";
}

/** Empty or unread evidence cannot establish successful acceptance. */
export function summarizeLaunchChecks(rows: readonly LaunchSummaryRow[]) {
  const required = rows.filter((row) => row.required);
  const failed = required.filter((row) => row.status === "fail").length;
  const pending = required.filter(
    (row) =>
      row.status !== "pass" &&
      row.status !== "fail" &&
      row.status !== "skipped",
  ).length;
  const stages = CHECKLIST_STAGES.map(({ key }) => {
    const evidence = rows.filter(
      (row) => row.stage === key && (row.required || row.status === "skipped"),
    );
    return {
      key,
      complete:
        evidence.length > 0 &&
        evidence.every(
          (row) => row.status === "pass" || row.status === "skipped",
        ),
    };
  });
  return {
    failed,
    pending,
    complete: stages.every((stage) => stage.complete),
    stages,
  };
}
