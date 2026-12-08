/**
 * Enrollment writes never echo server-owned identity or observation fields.
 * @package @vxture/opera
 * @layer Presentation
 * @category test
 * @author AI-Generated
 * @date 2026-12-06
 */
import { describe, expect, it } from "vitest";
import { officeEnrollmentInput } from "./office-integration";
describe("Office enrollment command", () => {
  it("retains the loaded generation and excludes server-owned fields", () => {
    expect(
      officeEnrollmentInput({
        enabled: false,
        downloadDomain: " agent.example.test ",
        revision: "9007199254740993",
        registeredDomain: "server.example.test",
      }),
    ).toEqual({
      enabled: false,
      downloadDomain: "agent.example.test",
      revision: "9007199254740993",
    });
  });
});
