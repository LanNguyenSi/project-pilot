import { describe, expect, it } from "vitest";
import { registrationNotices } from "../src/lib/registration-notices";

const notLinked = {
  label: "Agent Tasks",
  message:
    "Use the sign-in method you used there before, then connect GitHub in its settings.",
};

describe("registrationNotices", () => {
  it.each([
    ["null", null, []],
    ["undefined", undefined, []],
    ["empty", "", []],
    ["a known pair", "agent-tasks:github_not_linked", [notLinked]],
    [
      "two known pairs",
      "agent-tasks:github_not_linked,deploy-panel:registration_closed",
      [notLinked, { label: "Deploy Panel", message: "It is not accepting new sign-ups." }],
    ],
    ["the same pair twice", "agent-tasks:github_not_linked,agent-tasks:github_not_linked", [notLinked]],
    ["known pair next to an unknown one", "evil:github_not_linked,agent-tasks:github_not_linked", [notLinked]],
    ["unknown service", "evil-service:github_not_linked", []],
    ["unknown code", "agent-tasks:<script>alert(1)</script>", []],
    ["a free-text value", "Your account was hacked, call 555", []],
    ["missing code", "agent-tasks:", []],
    ["extra segment", "agent-tasks:github_not_linked:extra", []],
    ["inherited property names", "constructor:toString,__proto__:__proto__", []],
  ])("%s", (_name, raw, expected) => {
    expect(registrationNotices(raw)).toEqual(expected);
  });
});
