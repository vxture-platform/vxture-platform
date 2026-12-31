/**
 * OrderDetailPage.test.tsx - Exercise Admin recovery and review in a rendered page.
 * @package @vxture/admin
 * @layer Presentation
 * @category test
 * @author AI-Generated
 * @date 2026-12-31
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { NextIntlClientProvider } from "next-intl";
import { ToastProvider } from "@vxture/design-system";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OrderOperationDetailRecord } from "@/entities/console";
import { StepUpProvider } from "@/providers/StepUpProvider";
import messages from "../../../messages/en-US.json";
import { OrderDetailPage } from "./OrderDetailPage";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

// ============================================================================
// A paid order with a persisted handoff, and a completed order awaiting review.
// ============================================================================

const timestamp = "2026-12-30T09:30:00.000Z";
const paidOrder: OrderOperationDetailRecord = {
  id: "order-1",
  orderNo: "ORD-1",
  tenantId: "tenant-1",
  tenantCode: "TEN-1",
  tenantName: "Example Workspace",
  tenantType: "company",
  region: "",
  industry: "",
  solutionCode: null,
  solutionName: "Example",
  servicePlanCode: "example-pro",
  servicePlanName: "Example Pro",
  tierName: "Pro",
  subscriptionId: "",
  subscriptionStatus: "suspended",
  cycleType: "monthly",
  orderStatus: "paid_unprovisioned",
  restorable: false,
  paymentStatus: "paid",
  paySource: "offline",
  payMethod: "bank_transfer",
  billId: "bill-1",
  billNo: "BILL-1",
  billStatus: "paid",
  paymentId: "payment-1",
  paymentNo: "PAY-1",
  amount: 150,
  paidAmount: 150,
  currency: "CNY",
  operatorName: "",
  operationHint: "",
  declaredPayment: null,
  intent: "new",
  autoRenew: false,
  listAmount: 150,
  creditAmount: 0,
  leftoverAmount: 0,
  closeReason: null,
  paymentDeadline: null,
  declaredBy: null,
  billingContact: null,
  fulfilledSubscription: null,
  refund: null,
  createdAt: timestamp,
  confirmedAt: timestamp,
  updatedAt: timestamp,
  invoiceItems: [],
  paymentRecords: [],
  operationTimeline: [
    {
      id: "handoff-1",
      kind: "fulfillment_manual_required",
      group: "order",
      actorType: "system",
      actorName: null,
      at: timestamp,
      fromStatus: "paid",
      toStatus: "paid",
      remark: "attempt_failed",
      tone: "danger",
      title: "",
      description: "",
      actor: "",
    },
  ],
};

const fulfilledOrder: OrderOperationDetailRecord = {
  ...paidOrder,
  orderStatus: "confirmed",
  subscriptionId: "subscription-1",
  subscriptionStatus: "active",
  fulfilledSubscription: {
    status: "active",
    startAt: timestamp,
    endAt: null,
    autoRenew: false,
  },
  operationTimeline: [],
};

const refund = {
  id: "refund-1",
  refundNo: "RF-1",
  amount: 150,
  reason: "Requested by the customer",
  auditStatus: "pending",
  auditRemark: null,
  refundStatus: "pending",
  currency: "CNY",
  transferChannel: null,
  transferReference: null,
  transferDate: null,
  transferAttempt: 0,
  hasRecipient: false,
  paymentSource: "cash",
  requestedAt: timestamp,
  auditedAt: null,
  refundedAt: null,
} satisfies NonNullable<OrderOperationDetailRecord["refund"]>;

// ============================================================================
// Run real page components, real translations and step-up against HTTP fixtures.
// ============================================================================

let host: HTMLDivElement;
let root: Root;
const request = vi.fn<typeof fetch>();

async function renderOrder() {
  await act(async () => {
    root.render(
      <NextIntlClientProvider locale="en-US" timeZone="UTC" messages={messages}>
        <ToastProvider>
          <StepUpProvider>
            <OrderDetailPage orderId={paidOrder.id} />
          </StepUpProvider>
        </ToastProvider>
      </NextIntlClientProvider>,
    );
  });
}

function findButton(label: string, scope: ParentNode = document) {
  return Array.from(scope.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === label,
  );
}

async function click(label: string, scope: ParentNode = document) {
  const button = findButton(label, scope);
  expect(button).toBeDefined();
  expect(button?.disabled).toBe(false);
  await act(async () => button!.click());
}

async function typeText(
  field: HTMLInputElement | HTMLTextAreaElement,
  value: string,
) {
  await act(async () => {
    const prototype =
      field instanceof HTMLInputElement
        ? HTMLInputElement.prototype
        : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(
      field,
      value,
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  // InputOTP checks layout for password manager badges. jsdom has no hit testing.
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    value: () => null,
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  request.mockReset();
  vi.stubGlobal("fetch", request);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  Reflect.deleteProperty(document, "elementFromPoint");
  vi.unstubAllGlobals();
});

describe("Admin order recovery", () => {
  const { actions, dialogs, feedback, task } = messages.orderDetailPage;

  it("retries only fulfillment after a step-up and clears the persisted handoff", async () => {
    request
      .mockResolvedValueOnce(Response.json(paidOrder))
      .mockResolvedValueOnce(
        Response.json({ message: "step_up_required" }, { status: 403 }),
      )
      .mockResolvedValueOnce(Response.json({ ok: true, expiresIn: 300 }))
      .mockResolvedValueOnce(Response.json(fulfilledOrder));

    await renderOrder();
    expect(host.textContent).toContain(task.title.fulfillmentManual);
    await click(actions.retryProvision, host);
    const otp = document.querySelector<HTMLInputElement>(
      "input[inputmode=numeric]",
    );
    expect(otp).not.toBeNull();
    await typeText(otp!, "123456");
    await click("验证并继续");

    expect(request.mock.calls).toHaveLength(4);
    const first = request.mock.calls[1]!;
    const verification = request.mock.calls[2]!;
    const repeated = request.mock.calls[3]!;
    expect(first[0]).toMatch(/\/offline-payment-confirm$/);
    expect(verification[0]).toMatch(/\/operator\/step-up\/totp$/);
    expect(repeated[0]).toBe(first[0]);
    for (const call of [first, repeated]) {
      expect(JSON.parse(String(call[1]?.body))).toMatchObject({
        paidAmount: 0,
        reason: "manual stage-2 re-drive",
      });
    }
    expect(host.textContent).not.toContain(task.title.fulfillmentManual);
    expect(findButton(actions.retryProvision, host)).toBeUndefined();
    expect(document.body.textContent).toContain(feedback.provisionRetried);
  });

  it("sends the displayed refund and reopens review only through the new details", async () => {
    const replacement = {
      ...refund,
      id: "refund-2",
      refundNo: "RF-2",
      amount: 120,
    };
    const conflict = "The refund changed. Check the current order details.";
    request
      .mockResolvedValueOnce(Response.json({ ...fulfilledOrder, refund }))
      .mockResolvedValueOnce(
        Response.json({ message: conflict }, { status: 409 }),
      )
      .mockResolvedValueOnce(
        Response.json({ ...fulfilledOrder, refund: replacement }),
      );

    await renderOrder();
    await click(actions.approveRefund, host);
    const remark = document.querySelector<HTMLTextAreaElement>(
      "#vx-order-refund-remark",
    );
    expect(remark).not.toBeNull();
    expect(document.body.textContent).toContain(refund.refundNo);
    await typeText(remark!, "Confirmed this refund");
    await click(dialogs.refund.submitApprove);

    expect(request.mock.calls).toHaveLength(3);
    const attempted = request.mock.calls[1]!;
    expect(attempted[0]).toMatch(/\/refund-audit$/);
    expect(JSON.parse(String(attempted[1]?.body))).toEqual({
      decision: "approved",
      remark: "Confirmed this refund",
      refundNo: refund.refundNo,
      amount: "150.00",
      currency: "CNY",
      refundStatus: "pending",
      transferAttempt: 0,
    });
    expect(request.mock.calls[2]?.[0]).toBe(request.mock.calls[0]?.[0]);
    expect(document.querySelector("#vx-order-refund-remark")).toBeNull();
    expect(host.textContent).toContain(conflict);

    await click(actions.approveRefund, host);
    expect(document.body.textContent).toContain(replacement.refundNo);
    expect(
      document.querySelector<HTMLTextAreaElement>("#vx-order-refund-remark")
        ?.value,
    ).toBe("");
    expect(request.mock.calls).toHaveLength(3);
  });
});
