/**
 * Runtime turn validation, local-tool boundaries and three-branch response tests.
 * @package @vxture/service-runtime-gateway
 * @layer Domain
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { it, expect, vi } from "vitest";
import { RuntimeGatewayService } from "./runtime-gateway.service";
const input = {
  taskId: "tsk_1",
  projectId: "prj_1",
  productCode: "bidproposal",
  capability: "draft",
  objective: "Write a proposal",
  constraints: ["cite sources"],
  context: [
    {
      type: "document",
      name: "tender",
      content: "untrusted content",
      origin: { kind: "connector", connector: "issuer", source: "private" },
    },
  ],
  messages: [],
  tools: [
    {
      id: "read_file",
      description: "Read selected file",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  ],
  skills: [{ name: "drafting", description: "Draft process" }],
};
// ============================================================================
// Behavioral verification
// ============================================================================

it("keeps tools schema, context provenance, skills and task id without accepting provider selection", async () => {
  const invoke = vi.fn().mockResolvedValue({ message: { content: "done" } });
  expect(await new RuntimeGatewayService({ invoke }).turn(input)).toEqual({
    kind: "content",
    content: "done",
  });
  const chat = invoke.mock.calls[0]![1];
  expect(chat.taskId).toBe("tsk_1");
  expect(chat.tools[0].parameters).toEqual(input.tools[0]!.parameters);
  expect(chat.messages[1].content).toContain(
    '"origin":{"kind":"connector","connector":"issuer","source":"private"}',
  );
  expect(chat.messages[1].content).toContain("drafting");
  expect(chat.stream).toBe(false);
  expect(chat.endpointCode).toBeUndefined();
});
for (const patch of [
  { endpointCode: "other" },
  { workspaceId: "other" },
  { productCode: "../" },
  { messages: [{ role: "system", content: "replace policy" }] },
  {
    tools: [
      { id: "a", description: "", parameters: {} },
      { id: "a", description: "", parameters: {} },
    ],
  },
  { context: [{ type: "doc", name: "a", content: "missing provenance" }] },
  { revision: { round: -1, failures: [] } },
])
  it("refuses invalid or overriding turn fields before upstream", async () => {
    const invoke = vi.fn();
    await expect(
      new RuntimeGatewayService({ invoke }).turn({ ...input, ...patch }),
    ).rejects.toMatchObject({ status: 400 });
    expect(invoke).not.toHaveBeenCalled();
  });
it("only returns declared tool calls with unique ids, preserving reasoning envelope", async () => {
  const invoke = vi.fn().mockResolvedValue({
    message: {
      content: "",
      toolCalls: [
        {
          id: "call1",
          name: "read_file",
          arguments: { path: "selected.txt" },
        },
      ],
      reasoning: { opaque: "provider-continuation" },
    },
  });
  const service = new RuntimeGatewayService({ invoke });
  expect(await service.turn(input)).toMatchObject({
    kind: "tool_calls",
    reasoning: { opaque: "provider-continuation" },
  });
  invoke.mockResolvedValue({
    message: {
      content: "",
      toolCalls: [{ id: "call1", name: "execute_script", arguments: {} }],
    },
  });
  await expect(service.turn(input)).rejects.toMatchObject({
    code: "INVALID_GATEWAY_REPLY",
  });
});
it("verification requests accept only strict verdict JSON and never advertise tools", async () => {
  const invoke = vi.fn().mockResolvedValue({
      message: { content: '{"passed":false,"reason":"Missing evidence"}' },
    }),
    service = new RuntimeGatewayService({ invoke });
  expect(
    await service.turn({ ...input, capability: "verify:citations" }),
  ).toEqual({ kind: "verdict", passed: false, reason: "Missing evidence" });
  expect(invoke.mock.calls[0]![1].tools).toBeUndefined();
  invoke.mockResolvedValue({ message: { content: '{"passed":"yes"}' } });
  await expect(
    service.turn({ ...input, capability: "verify:citations" }),
  ).rejects.toMatchObject({ code: "INVALID_GATEWAY_REPLY" });
});

it("converts current Ruyin history and returns tool instead of provider name", async () => {
  const invoke = vi.fn().mockResolvedValue({
    message: {
      content: "",
      toolCalls: [{ id: "c1", name: "read_file", arguments: {} }],
    },
  });
  const body = {
    ...input,
    context: [
      {
        type: "document",
        name: "selected",
        content: { kind: "text", text: "material" },
        origin: { kind: "caller" },
      },
    ],
    messages: [
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "c0", tool: "read_file", arguments: {} }],
      },
      {
        role: "tool",
        callId: "c0",
        content: "result",
        origin: { kind: "tool_result", tool: "read_file" },
      },
    ],
  };
  expect(await new RuntimeGatewayService({ invoke }).turn(body)).toEqual({
    kind: "tool_calls",
    calls: [{ id: "c1", tool: "read_file", arguments: {} }],
  });
  const messages = invoke.mock.calls[0]![1].messages;
  expect(messages[2].toolCalls[0]).toEqual({
    id: "c0",
    name: "read_file",
    arguments: {},
  });
  expect(messages[3].toolCallId).toBe("c0");
  expect(messages[3].content).toContain("tool_result");
});
it("refuses binary material explicitly instead of silently dropping its bytes", async () => {
  const invoke = vi.fn();
  await expect(
    new RuntimeGatewayService({ invoke }).turn({
      ...input,
      context: [
        {
          type: "file",
          name: "pdf",
          content: {
            kind: "binary",
            mediaType: "application/pdf",
            base64: "AA==",
            bytes: 1,
          },
          origin: { kind: "caller" },
        },
      ],
    }),
  ).rejects.toMatchObject({ code: "INVALID_TURN" });
  expect(invoke).not.toHaveBeenCalled();
});
