import React, { useEffect, useRef, useState } from "react";
import {
  AI_EFFORT_OPTIONS,
  getModelPresetsForProvider,
  type AiEffortLevel,
  type AiModelPreset,
  type AiProviderKind,
} from "../../shared/types";
import { IconBrain, IconCheck, IconChevronDown } from "./Icons";

const CUSTOM_SENTINEL = "__custom__";

// Compact 5-step picker list so the thinking menu stays short and scannable.
const COMPACT_EFFORT_VALUES: readonly AiEffortLevel[] = [
  "off",
  "low",
  "medium",
  "high",
  "max",
];

function useOutsideClose(
  ref: React.RefObject<HTMLElement | null>,
  open: boolean,
  onClose: () => void,
) {
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [ref, open, onClose]);
}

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
  const [menuOpen, setMenuOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement | null>(null);
  useOutsideClose(anchorRef, menuOpen, () => setMenuOpen(false));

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

  const activePresetLabel =
    presets.find((p) => p.id === trimmed)?.label || trimmed || "Select model";

  if (bare) {
    if (customMode) {
      return (
        <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
          <input
            className="field-input"
            style={{ width: 155, height: 24, padding: "0 8px", fontSize: 11.5 }}
            placeholder={placeholder}
            aria-label={`${ariaLabel} custom input`}
            value={value}
            onChange={(e) => onChange(e.target.value)}
          />
          <button
            type="button"
            className="studio-select-bare"
            style={{ fontSize: 11, opacity: 0.78, cursor: "pointer" }}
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
      <div className="vz-popover-anchor" ref={anchorRef}>
        <button
          type="button"
          className={`vz-popover-trigger ${className || "studio-select-bare"}`}
          style={selectStyle}
          aria-label={ariaLabel}
          aria-haspopup="listbox"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((o) => !o)}
        >
          <span className="vz-popover-trigger-label">{activePresetLabel}</span>
          <IconChevronDown size={10} />
        </button>
        {menuOpen && (
          <div className="vz-choice-menu vz-choice-menu--up" role="listbox" aria-label={ariaLabel}>
            {presets.map((preset) => {
              const selected = preset.id === trimmed;
              return (
                <button
                  key={preset.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`vz-choice-item ${selected ? "active" : ""}`}
                  onClick={() => {
                    onChange(preset.id);
                    setMenuOpen(false);
                  }}
                >
                  <span className="vz-choice-item-label">{preset.label}</span>
                  {selected && <IconCheck size={12} />}
                </button>
              );
            })}
            <div className="vz-choice-divider" />
            <button
              type="button"
              role="option"
              aria-selected={false}
              className="vz-choice-item muted"
              onClick={() => {
                setCustomMode(true);
                setMenuOpen(false);
              }}
            >
              <span className="vz-choice-item-label">Custom model ID...</span>
            </button>
          </div>
        )}
      </div>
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
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement | null>(null);
  useOutsideClose(anchorRef, open, () => setOpen(false));

  const compactOptions = React.useMemo(
    () => AI_EFFORT_OPTIONS.filter((opt) => COMPACT_EFFORT_VALUES.includes(opt.value)),
    [],
  );
  const activeOption =
    AI_EFFORT_OPTIONS.find((opt) => opt.value === current) ?? compactOptions[2]!;

  return (
    <div className="vz-popover-anchor" ref={anchorRef}>
      <button
        type="button"
        className={`chat-effort-pill ${compact ? "compact" : ""} ${open ? "is-open" : ""}`}
        title="Reasoning & thinking effort for next message"
        aria-label="Reasoning effort"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <IconBrain size={12} />
        <span className="chat-effort-label">
          {compact ? activeOption.shortLabel : activeOption.label}
        </span>
        <IconChevronDown size={10} />
      </button>
      {open && (
        <div
          className="vz-choice-menu vz-choice-menu--up vz-choice-menu--effort"
          role="listbox"
          aria-label="Thinking effort"
        >
          <div className="vz-choice-menu-title">Thinking</div>
          {compactOptions.map((opt) => {
            const selected = opt.value === current;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={selected}
                className={`vz-choice-item ${selected ? "active" : ""}`}
                onClick={() => {
                  onChange(opt.value);
                  setOpen(false);
                }}
              >
                <span className="vz-choice-item-label">{opt.shortLabel}</span>
                {selected && <IconCheck size={12} />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
