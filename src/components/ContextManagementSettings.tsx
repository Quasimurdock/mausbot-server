import { useRef, useState } from "react";

import { t } from "@/lib/i18n";
import { api, type ConfigStatus, type InstanceInfo } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import type { ContextManageSettings } from "../../shared/context-management";
import { Select } from "./Select";
import { LearnMore, SettingRow, SettingsLinkRow, SettingsRows, StatusDot, Switch } from "./SettingsPrimitives";
import { useSettingsShell } from "./settings/settings-shell";

type ModelChoice = { instanceId: string; model: string };
type ManageDraft = Pick<ContextManageSettings, "enabled" | "summaryModel" | "notesModel">;

const JOIN = "\u0001";
const encodeSummary = (selection: ModelChoice): string => `${selection.instanceId}${JOIN}${selection.model}`;
const decodeSummary = (value: string): ModelChoice | null => {
  const [instanceId, model, ...rest] = value.split(JOIN);
  return instanceId && model && !rest.length ? { instanceId, model } : null;
};

/** Context management (§ advanced): the on switch, the engine that writes compaction summaries and the engine that
 * writes the session notes (the background note-taker reads this one from config.json). Saved as you go, like the
 * backup model: each model row names the chosen engine and whether it can be reached right now. */
export function ContextManagementSettings() {
  const state = useStoreSelector((s) => ({ config: s.config, instances: s.instances }), sameFields), dispatch = useStoreDispatch();
  const { go } = useSettingsShell();
  const [draft, setDraft] = useState<ManageDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [more, setMore] = useState(false);
  const inFlight = useRef(false);
  const stored = state.config?.context?.manage;
  const value: ManageDraft = draft ?? { enabled: stored?.enabled !== false, summaryModel: stored?.summaryModel ?? null, notesModel: stored?.notesModel ?? null };
  const engines = state.instances.filter((instance) => instance.snapshot.state === "available" && !instance.policy && instance.capabilities?.backgroundText !== false);
  const modelsOf = (instance: InstanceInfo) =>
    instance.models.options.filter((model) => !model.orgBlocked && !model.needsCliUpdate && (instance.snapshot.authenticated !== false || model.custom));
  const options = engines.map((instance) => ({ instance, models: modelsOf(instance) })).filter((entry) => entry.models.length > 0);
  // The note-taker is an OpenAI-compatible chat client, so only gateway engines can write notes.
  const noteOptions = options.filter(({ instance }) => instance.driverKind === "openai-compat");
  const chosen = value.summaryModel;
  const known = chosen ? state.instances.find((instance) => instance.instanceId === chosen.instanceId) : undefined;
  const usable = chosen ? engines.find((instance) => instance.instanceId === chosen.instanceId) : undefined;
  const model = chosen && usable ? modelsOf(usable).find((item) => item.id === chosen.model) : undefined;

  const notesChosen = value.notesModel;
  const notesKnown = notesChosen ? state.instances.find((instance) => instance.instanceId === notesChosen.instanceId) : undefined;
  const notesUsable = notesChosen ? noteOptions.find(({ instance }) => instance.instanceId === notesChosen.instanceId) : undefined;
  const notesModel = notesChosen && notesUsable ? notesUsable.models.find((item) => item.id === notesChosen.model) : undefined;

  const save = async (patch: Partial<ManageDraft>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setDraft({ ...value, ...patch });
    setSaving(true);
    setError("");
    try {
      const config = await api<ConfigStatus>("/api/config", {
        method: "PUT",
        body: JSON.stringify({ context: { manage: patch } }),
      });
      dispatch({ type: "configStatus", config });
      setDraft(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("settings.contextManagement.error"));
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  };

  const problem = !chosen ? ""
    : !known ? t("settings.recovery.unavailable", { name: chosen.instanceId })
    : known.snapshot.state !== "available" ? t("settings.contextManagement.engineMissing")
    : !usable ? t("settings.contextManagement.engineOff")
    : !model ? t("settings.contextManagement.modelUnavailable")
    : "";
  const notesProblem = !notesChosen ? ""
    : !notesKnown ? t("settings.recovery.unavailable", { name: notesChosen.instanceId })
    : notesKnown.snapshot.state !== "available" ? t("settings.contextManagement.engineMissing")
    : !notesUsable ? t("settings.contextManagement.notesGatewayOnly")
    : !notesModel ? t("settings.contextManagement.modelUnavailable")
    : "";
  const status = error ? <span role="alert" className="text-danger">{error}</span>
    : saving ? <span role="status">{t("settings.threads.saving")}</span>
    : !chosen ? undefined
    : problem ? <span role="status" data-context-summary-status="warning" className="flex items-center"><StatusDot tone="warning" />{problem}</span>
    : <span role="status" data-context-summary-status="ready" className="flex items-center"><StatusDot tone="success" />{t("settings.contextManagement.ready")}</span>;
  const notesStatus = saving ? undefined
    : !notesChosen ? undefined
    : notesProblem ? <span role="status" data-context-notes-status="warning" className="flex items-center"><StatusDot tone="warning" />{notesProblem}</span>
    : <span role="status" data-context-notes-status="ready" className="flex items-center"><StatusDot tone="success" />{t("settings.contextManagement.ready")}</span>;
  const summaryLabel = chosen
    ? state.instances.find((instance) => instance.instanceId === chosen.instanceId)?.models.options.find((item) => item.id === chosen.model)?.label ?? chosen.model
    : "";
  const followSummary = chosen
    ? t("settings.contextManagement.followSummaryNamed", { name: summaryLabel })
    : t("settings.contextManagement.followSummaryDefault");
  return (
    <SettingsRows selectWidth={220}>
      <SettingRow title={t("settings.contextManagement.enable")}
        subtitle={<span id="context-management-help">{t("settings.contextManagement.short")}{" "}<LearnMore onClick={() => setMore((open) => !open)} /></span>}
        message={more || (!value.enabled && error) ? <span data-context-manage-more="" className="flex flex-col gap-1">
          {more && <span id="context-management-scope">{t("settings.contextManagement.help")}</span>}
          {!value.enabled && error && <span role="alert" className="text-danger">{error}</span>}
        </span> : undefined}>
        <Switch id="context-management-enabled" checked={value.enabled} disabled={saving || !state.config} aria-label={t("settings.contextManagement.enable")}
          aria-describedby="context-management-help" onClick={() => void save({ enabled: !value.enabled })} />
      </SettingRow>
      {value.enabled && <SettingRow title={t("settings.contextManagement.summaryModel")} subtitle={t("settings.contextManagement.summaryModelShort")} message={status}>
        <Select id="context-summary-model" aria-label={t("settings.contextManagement.summaryModel")} value={chosen ? encodeSummary(chosen) : ""} disabled={saving || !state.config}
          onChange={(event) => { void save({ summaryModel: decodeSummary(event.target.value) }); }}>
          <option value="">{t("settings.contextManagement.followBot")}</option>
          {chosen && !options.some(({ instance, models }) => instance.instanceId === chosen.instanceId && models.some((item) => item.id === chosen.model)) && (
            <option value={encodeSummary(chosen)} disabled>{t("settings.recovery.unavailable", { name: `${chosen.model} · ${known?.displayName ?? chosen.instanceId}` })}</option>
          )}
          {options.map(({ instance, models }) => (
            <optgroup key={instance.instanceId} label={instance.displayName}>
              {models.map((item) => <option key={item.id} value={encodeSummary({ instanceId: instance.instanceId, model: item.id })}>{item.label}</option>)}
            </optgroup>
          ))}
        </Select>
      </SettingRow>}
      {value.enabled && <SettingRow title={t("settings.contextManagement.notesModel")} subtitle={t("settings.contextManagement.notesModelShort")} message={notesStatus}>
        <Select id="context-notes-model" aria-label={t("settings.contextManagement.notesModel")} value={notesChosen ? encodeSummary(notesChosen) : ""} disabled={saving || !state.config}
          onChange={(event) => { void save({ notesModel: decodeSummary(event.target.value) }); }}>
          <option value="">{followSummary}</option>
          {notesChosen && !noteOptions.some(({ instance, models }) => instance.instanceId === notesChosen.instanceId && models.some((item) => item.id === notesChosen.model)) && (
            <option value={encodeSummary(notesChosen)} disabled>{t("settings.recovery.unavailable", { name: `${notesChosen.model} · ${notesKnown?.displayName ?? notesChosen.instanceId}` })}</option>
          )}
          {noteOptions.map(({ instance, models }) => (
            <optgroup key={instance.instanceId} label={instance.displayName}>
              {models.map((item) => <option key={item.id} value={encodeSummary({ instanceId: instance.instanceId, model: item.id })}>{item.label}</option>)}
            </optgroup>
          ))}
        </Select>
      </SettingRow>}
      <SettingsLinkRow title={t("settings.contextManagement.usage")} subtitle={t("settings.contextManagement.usageHint")}
        onClick={() => go("usage")} data={{ "data-context-usage-link": "" }} />
    </SettingsRows>
  );
}
