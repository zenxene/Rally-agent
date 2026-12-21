// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_COACH } from "../../../shared/coach";
import { CoachForm } from "./CoachForm";

afterEach(() => vi.unstubAllGlobals());

it.each([["desktop", "local"], ["desktop", "cloud"], ["android", "cloud"]])(
  "%s/%s: Coach switches save independently while shared controls remain editable",
  async (platform, mode) => {
    const model = { provider: "fake", model: "coach", thinkingLevel: "high" as const };
    const settings = { ...DEFAULT_COACH, model };
    const update = vi.fn(async (patch: Partial<typeof DEFAULT_COACH>) => Object.assign(settings, patch));
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("runtime", { mode, platform });
    vi.stubGlobal("rally", { coach: { getState: async () => ({ ...settings }), update },
      models: { getState: async () => ({ available: [{ provider: "fake", id: "coach", name: "Test coach", thinkingLevels: ["high"] }] }) } });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<CoachForm />));
      const control = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
      expect(control("记忆整理与点子").getAttribute("aria-checked")).toBe("false");
      expect(control("自动静默接手").getAttribute("aria-checked")).toBe("true");
      for (const label of ["教练模型", "思考强度", "静默开始小时", "静默结束分钟"]) expect(control(label).matches(":disabled")).toBe(false);
      expect(control("点子频率").disabled).toBe(true);
      expect(host.textContent!.includes("当前为服务器时间")).toBe(mode === "cloud");
      await act(async () => control("自动静默接手").click());
      settings.enabled = true; // a second device edited memory settings after this form opened
      await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent === "保存")!.click());
      expect(update.mock.calls).toEqual([[{ autoHandoff: false }]]);
      expect(control("记忆整理与点子").getAttribute("aria-checked")).toBe("true");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  },
);
