// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { InstanceInfo } from "@/state/store";

type Manage = { enabled?: boolean; summaryModel?: { instanceId: string; model: string } | null; notesModel?: { instanceId: string; model: string } | null };
const fixture = vi.hoisted(() => ({
  state: { instances: [] as InstanceInfo[], bots: [], config: {} as { context?: { manage?: Manage; compactAt?: number | null } } },
  patches: [] as unknown[],
  dispatched: [] as Array<{ type: string; config?: unknown }>,
  go: vi.fn(),
}));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({
    state: fixture.state,
    dispatch: (action: { type: string; config?: unknown }) => {
      fixture.dispatched.push(action);
      if (action.type === "configStatus") fixture.state = { ...fixture.state, config: action.config as typeof fixture.state.config };
    },
    refreshInstances: async () => {}, refreshModels: async () => {},
  }),
  api: async (_path: string, init: { body: string }) => {
    const patch = JSON.parse(init.body) as { context: { manage: Manage } };
    fixture.patches.push(patch);
    const before = fixture.state.config.context?.manage ?? {};
    return { context: { manage: { enabled: true, ...before, ...patch.context.manage }, compactAt: null } };
  },
}));
vi.mock("./settings/settings-shell", () => ({ useSettingsShell: () => ({ go: fixture.go }) }));

const { ContextManagementSettings } = await import("./ContextManagementSettings");

const engine = (over: Partial<InstanceInfo> = {}): InstanceInfo => ({
  instanceId: "smec-gateway", driverKind: "openai-compat", displayName: "smec-gateway",
  snapshot: { state: "available", authenticated: true },
  models: { default: "qwen3.8-flash", options: [{ id: "qwen3.8-flash", label: "qwen3.8-flash" }, { id: "glm-5.3", label: "GLM 5.3" }] },
  capabilities: { backgroundText: true },
  ...over,
}) as InstanceInfo;
const claude = engine({
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
  models: { default: "m", options: [{ id: "m", label: "Opus" }] },
});

let container: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  fixture.patches.length = 0;
  fixture.dispatched.length = 0;
  fixture.go.mockReset();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

const show = async (manage?: Manage, instances: InstanceInfo[] = [engine(), claude]) => {
  fixture.state = { instances, bots: [], config: manage ? { context: { manage, compactAt: null } } : {} };
  await act(async () => { root.render(createElement(ContextManagementSettings)); });
};
const toggle = () => container.querySelector<HTMLButtonElement>("#context-management-enabled")!;
const select = () => container.querySelector<HTMLSelectElement>("select[data-select-native]")!;
const status = () => container.querySelector<HTMLElement>("[data-context-summary-status]");
const notesSelect = () => [...container.querySelectorAll<HTMLSelectElement>("select[data-select-native]")].at(-1)!;
const notesStatus = () => container.querySelector<HTMLElement>("[data-context-notes-status]");
const changeNotes = async (value: string) => {
  const el = notesSelect();
  el.value = value;
  await act(async () => { el.dispatchEvent(new Event("change", { bubbles: true })); });
};
const change = async (value: string) => {
  const el = select();
  el.value = value;
  await act(async () => { el.dispatchEvent(new Event("change", { bubbles: true })); });
};

describe("ContextManagementSettings", () => {
  it("is on out of the box, follows each bot's model, and links to summary usage", async () => {
    await show();
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(select().value).toBe("");
    expect([...select().querySelectorAll("option")].map((option) => option.textContent)).toEqual(["Each bot's own model", "qwen3.8-flash", "GLM 5.3", "Opus"]);
    expect([...select().querySelectorAll("optgroup")].map((group) => group.getAttribute("label"))).toEqual(["smec-gateway", "Claude"]);
    expect(status()).toBeNull();
    await act(async () => { container.querySelector<HTMLButtonElement>("[data-context-usage-link]")!.click(); });
    expect(fixture.go).toHaveBeenCalledWith("usage");
  });

  it("turns context management off with one saved key and hides the model row", async () => {
    await show({ enabled: true });
    await act(async () => { toggle().click(); });
    expect(fixture.patches).toEqual([{ context: { manage: { enabled: false } } }]);
    expect(fixture.dispatched).toEqual([expect.objectContaining({ type: "configStatus" })]);
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(container.querySelector("select[data-select-native]")).toBeNull();
  });

  it("saves the chosen engine and model and says it is ready", async () => {
    await show({ enabled: true, summaryModel: null });
    await change(`smec-gateway\u0001qwen3.8-flash`);
    expect(fixture.patches).toEqual([{ context: { manage: { summaryModel: { instanceId: "smec-gateway", model: "qwen3.8-flash" } } } }]);
    expect(fixture.dispatched).toEqual([expect.objectContaining({ type: "configStatus" })]);
    expect(select().value).toBe(`smec-gateway\u0001qwen3.8-flash`);
    expect(status()!.getAttribute("data-context-summary-status")).toBe("ready");
    expect(status()!.textContent).toBe("Ready");
    await change("");
    expect(fixture.patches.at(-1)).toEqual({ context: { manage: { summaryModel: null } } });
    expect(status()).toBeNull();
  });

  it("names a saved model that cannot be reached right now", async () => {
    await show({ enabled: true, summaryModel: { instanceId: "smec-gateway", model: "qwen3.8-flash" } }, [engine({ snapshot: { state: "unavailable" } })]);
    expect(status()!.getAttribute("data-context-summary-status")).toBe("warning");
    expect(status()!.textContent).toBe("Engine is not connected");
    expect(select().value).toBe(`smec-gateway\u0001qwen3.8-flash`);
    await show({ enabled: true, summaryModel: { instanceId: "ghost", model: "m" } }, []);
    expect(status()!.textContent).toBe("ghost (unavailable)");
    expect(select().value).toBe(`ghost\u0001m`);
  });

  it("leaves engines that are off or have no text call out of the list", async () => {
    await show(undefined, [engine(), claude, engine({ instanceId: "codex", displayName: "Codex", capabilities: { backgroundText: false } }), engine({ instanceId: "pinned", displayName: "Pinned", policy: { organizationName: "Org", reason: "managed" } })]);
    expect([...select().querySelectorAll("optgroup")].map((group) => group.getAttribute("label"))).toEqual(["smec-gateway", "Claude"]);
  });

 it("follows the summary model for session notes by default and names it", async () => {
    await show({ enabled: true, summaryModel: { instanceId: "smec-gateway", model: "glm-5.3" } });
    expect(notesSelect().value).toBe("");
    expect([...notesSelect().querySelectorAll("option")].map((option) => option.textContent)).toEqual(["Same as summary model (GLM 5.3)", "qwen3.8-flash", "GLM 5.3"]);
    expect(notesStatus()).toBeNull();
    await show({ enabled: true, summaryModel: null });
    expect(notesSelect().querySelector("option")!.textContent).toBe("Same as summary model (qwen3.8-flash when unset)");
  });

  it("offers only gateway engines for notes and saves its own model", async () => {
    await show({ enabled: true, summaryModel: { instanceId: "smec-gateway", model: "glm-5.3" } }, [engine(), claude]);
    expect([...notesSelect().querySelectorAll("optgroup")].map((group) => group.getAttribute("label"))).toEqual(["smec-gateway"]);
    await changeNotes(`smec-gateway\u0001glm-5.3`);
    expect(fixture.patches).toEqual([{ context: { manage: { notesModel: { instanceId: "smec-gateway", model: "glm-5.3" } } } }]);
    expect(notesSelect().value).toBe(`smec-gateway\u0001glm-5.3`);
    expect(notesStatus()!.getAttribute("data-context-notes-status")).toBe("ready");
    expect(notesStatus()!.textContent).toBe("Ready");
    await changeNotes("");
    expect(fixture.patches.at(-1)).toEqual({ context: { manage: { notesModel: null } } });
    expect(notesStatus()).toBeNull();
  });

  it("warns when a saved notes model points at an engine that cannot write notes", async () => {
    await show({ enabled: true, notesModel: { instanceId: "claude", model: "m" } }, [engine(), claude]);
    expect(notesStatus()!.getAttribute("data-context-notes-status")).toBe("warning");
    expect(notesStatus()!.textContent).toBe("Session notes need an OpenAI-compatible gateway engine");
    expect(notesSelect().value).toBe(`claude\u0001m`);
  });
});
