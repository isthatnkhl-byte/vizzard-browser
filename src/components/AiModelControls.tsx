import React, { useEffect, useState } from "react";
import {
  AI_EFFORT_OPTIONS,
  getModelPresetsForProvider,
  type AiEffortLevel,
  type AiModelPreset,
  type AiProviderKind,
} from "../../shared/types";
import { IconBrain, IconChevronDown } from "./Icons";

const CUSTOM_SENTINEL = "__custom__";

interface ModelPresetSelectProps {
  provider: AiProviderKind;
  value: string;
  onChange: (modelId: string) => void;
  className?: string;
  selectStyle?: React.CSSProperties;
  placeholder?: string;
  includeEmptyOption?: boolean;
  emptyOptionLabel?: string;
  extraPresets?: readonly AiModelPreset[];
  bare?: boolean;
  ariaLabel?: string;
}

export const ModelPresetSelect: React.FC<ModelPresetSelectProps> = ({
  provider,
  value,
  onChange,
  className = "field-select",
  selectStyle,
  placeholder = "Enter custom model ID",
  includeEmptyOption = false,
  emptyOptionLabel = "Same as primary model",
  extraPresets,
  bare = false,
  ariaLabel = "Model identifier",
}) => {
  const basePresets = getModelPresetsForProvider(provider);
  const presets = React.useMemo(() => {
    const merged: AiModelPreset[] = [...basePresets];
    for (const item of extraPresets ?? []) {
      if (!merged.some((m) => m.id === item.id)) {
        merged.push(item);
      }
    }
    return merged;
  }, [basePresets, extraPresets]);

  const trimmed = value.trim();
  const isKnownPreset =
    (includeEmptyOption && trimmed === "") || presets.some((p) => p.id === trimmed);
  const [customMode, setCustomMode] = useState<boolean>(() => !isKnownPreset && trimmed !== "");

  useEffect(() => {
    const matchesPreset =
      (includeEmptyOption && value.trim() === "") ||
      presets.some((p) => p.id === value.trim());
    if (matchesPreset) {
      setCustomMode(false);
    } else if (value.trim() !== "") {
      setCustomMode(true);
    }
  }, [provider, value, includeEmptyOption, presets]);

  if (bare) {
    if (customMode) {
      return (
        <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
          <input
            className="field-input"
            style={{ width: 155, height: 22, padding: "0 6px", fontSize: 11.5 }}
            placeholder={placeholder}
            aria-label={`${ariaLabel} custom input`}
            value={value}
            onChange={(e) => onChange(e.target.value)}
          />
          <button
            type="button"
            className="studio-select-bare"
            style={{ fontSize: 11, opacity: 0.75, cursor: "pointer" }}
            title="Switch back to preset list"
            onClick={() => {
              setCustomMode(false);
              if (!isKnownPreset) {
                onChange(includeEmptyOption ? "" : (presets[0]?.id ?? ""));
              }
            }}
          >
            Presets
          </button>
        </span>
      );
    }
    return (
      <select
        className={className || "studio-select-bare"}
        style={selectStyle}
        aria-label={ariaLabel}
        value={isKnownPreset ? trimmed : CUSTOM_SENTINEL}
        onChange={(e) => {
          const picked = e.target.value;
          if (picked === CUSTOM_SENTINEL) {
            setCustomMode(true);
            return;
          }
          onChange(picked);
        }}
      >
        {presets.map((preset) => (
          <option key={preset.id} value={preset.id}>
            {preset.label}
          </option>
        ))}
        {!isKnownPreset && trimmed && (
          <option value={CUSTOM_SENTINEL}>{trimmed}</option>
        )}
        <option value={CUSTOM_SENTINEL}>Custom model ID...</option>
      </select>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, flex: 1, minWidth: 0 }}>
      <select
        className={className}
        style={selectStyle}
        aria-label={ariaLabel}
        value={customMode ? CUSTOM_SENTINEL : isKnownPreset ? trimmed : CUSTOM_SENTINEL}
        onChange={(e) => {
          const picked = e.target.value;
          if (picked === CUSTOM_SENTINEL) {
            setCustomMode(true);
          } else {
            setCustomMode(false);
            onChange(picked);
          }
        }}
      >
        {includeEmptyOption && <option value="">{emptyOptionLabel}</option>}
        {presets.map((preset) => (
          <option key={preset.id} value={preset.id}>
            {preset.label} ({preset.id})
          </option>
        ))}
        <option value={CUSTOM_SENTINEL}>Custom model ID...</option>
      </select>
      {customMode && (
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <input
            className="field-input"
            style={{ flex: 1, minWidth: 0 }}
            placeholder={placeholder}
            aria-label={`${ariaLabel} custom input`}
            value={value}
            onChange={(e) => onChange(e.target.value)}
          />
          <button
            type="button"
            className="secondary-btn"
            style={{ height: 30, padding: "0 8px", fontSize: 11, flexShrink: 0 }}
            onClick={() => {
              setCustomMode(false);
              onChange(includeEmptyOption ? "" : (presets[0]?.id ?? ""));
            }}
          >
            Presets
          </button>
        </div>
      )}
    </div>
  );
};

interface EffortSelectPillProps {
  value: AiEffortLevel | undefined;
  onChange: (effort: AiEffortLevel) => void;
  compact?: boolean;
}

export const EffortSelectPill: React.FC<EffortSelectPillProps> = ({
  value,
  onChange,
  compact = false,
}) => {
  const current = value ?? "medium";
  return (
    <label
      className={`chat-effort-pill ${compact ? "compact" : ""}`}
      title="Reasoning & thinking effort for next message"
    >
      <IconBrain size={12} />
      <select
        className="chat-effort-select"
        aria-label="Reasoning effort"
        value={current}
        onChange={(e) => onChange(e.target.value as AiEffortLevel)}
      >
        {AI_EFFORT_OPTIONS.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {compact ? opt.shortLabel : `Effort: ${opt.label}`}
          </option>
        ))}
      </select>
      <IconChevronDown size={10} />
    </label>
  );
};
