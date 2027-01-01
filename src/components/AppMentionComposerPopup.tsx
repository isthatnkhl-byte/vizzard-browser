import React, { useEffect, useState } from "react";
import {
  getConnectionFaviconUrl,
  getExternalAppFaviconUrl,
  matchCatalogAppForConnection,
} from "../../shared/externalApps";
import { IconExternalLink, IconPuzzle, useResolvedFavicon } from "./Icons";

export interface ConnectedAppSummary {
  id: string;
  name: string;
  endpoint: string;
  transport?: "http" | "stdio";
  authType: "none" | "bearer" | "oauth";
  status: string;
  toolCount: number;
  error?: string;
}

export interface AtMentionMatch {
  start: number;
  end: number;
  query: string;
}

/**
 * Detects an active `@query` mention right before the caret when preceded by
 * start-of-input or whitespace (so emails like `a@b.com` do not trigger).
 */
export function detectAtMention(value: string, cursorPos: number): AtMentionMatch | null {
  const safeCursor = Math.max(0, Math.min(cursorPos, value.length));
  const prefix = value.slice(0, safeCursor);
  const match = /(?:^|\s)@([^\s@]{0,40})$/.exec(prefix);
  if (!match) return null;
  const full = match[0];
  const atOffset = full.indexOf("@");
  const start = prefix.length - full.length + atOffset;
  return {
    start,
    end: safeCursor,
    query: match[1] ?? "",
  };
}

export function applyAtMention(
  value: string,
  match: AtMentionMatch,
  appName: string,
): { nextValue: string; nextCursor: number } {
  const token = `@${appName} `;
  const before = value.slice(0, match.start);
  const after = value.slice(match.end).replace(/^\s+/, "");
  const nextValue = `${before}${token}${after}`;
  return {
    nextValue,
    nextCursor: before.length + token.length,
  };
}

export function useConnectedMcpApps(): ConnectedAppSummary[] {
  const [apps, setApps] = useState<ConnectedAppSummary[]>([]);

  useEffect(() => {
    const api = typeof window !== "undefined" ? window.vizzardAPI : undefined;
    if (!api) return;
    let cancelled = false;
    void api
      .invoke("mcp:connections-list", {})
      .then((list) => {
        if (!cancelled && Array.isArray(list)) {
          setApps(list as ConnectedAppSummary[]);
        }
      })
      .catch(() => {});
    const unsubscribe = api.subscribeState?.("mcp.connections", (snap) => {
      if (!cancelled && snap && Array.isArray(snap.connections)) {
        setApps(snap.connections as ConnectedAppSummary[]);
      }
    });
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, []);

  return apps;
}

export const AppLogoAvatar: React.FC<{
  domain?: string;
  faviconUrl?: string;
  monogram: string;
  badgeBg?: string;
  badgeFg?: string;
  size?: number;
}> = ({
  domain,
  faviconUrl,
  monogram,
  badgeBg = "#27272A",
  badgeFg = "#FFFFFF",
  size = 38,
}) => {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const explicitFavicon = faviconUrl && faviconUrl.trim() ? faviconUrl.trim() : undefined;
  const fallbackExternal = domain ? getExternalAppFaviconUrl(domain, 64) : undefined;
  const pageUrl = domain
    ? /^https?:\/\//i.test(domain)
      ? domain
      : `https://${domain.replace(/^\/+/, "")}`
    : undefined;
  const resolvedFavicon = useResolvedFavicon(
    explicitFavicon || (fallbackExternal && fallbackExternal.trim() ? fallbackExternal : undefined),
    pageUrl,
  );
  const src = resolvedFavicon;

  if (!src || failedSrc === src) {
    return (
      <div
        className="extapps-card-badge"
        style={{
          width: size,
          height: size,
          backgroundColor: badgeBg,
          color: badgeFg,
          fontSize: Math.max(10, Math.round(size * 0.34)),
        }}
      >
        {monogram}
      </div>
    );
  }

  return (
    <div
      className="extapps-card-badge extapps-favicon-tile"
      style={{ width: size, height: size }}
    >
      <img
        src={src}
        alt=""
        width={Math.round(size * 0.64)}
        height={Math.round(size * 0.64)}
        className="extapps-favicon-img"
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => setFailedSrc(src)}
      />
    </div>
  );
};

export const AppMentionComposerPopup: React.FC<{
  apps: ConnectedAppSummary[];
  query: string;
  activeIndex: number;
  onSelect: (app: ConnectedAppSummary) => void;
  onHoverIndex: (index: number) => void;
  onOpenExternalApps: () => void;
}> = ({
  apps,
  query,
  activeIndex,
  onSelect,
  onHoverIndex,
  onOpenExternalApps,
}) => {
  const q = query.trim().toLowerCase();
  const filtered = q
    ? apps.filter(
        (app) =>
          app.name.toLowerCase().includes(q) ||
          app.endpoint.toLowerCase().includes(q),
      )
    : apps;

  return (
    <div className="mention-popup" role="listbox" aria-label="Connected external apps">
      <div className="mention-popup-head">
        <span>External Apps</span>
        <span className="mention-popup-count">{apps.length} connected</span>
      </div>
      {filtered.length === 0 ? (
        <button
          type="button"
          className="mention-popup-empty-btn"
          onMouseDown={(e) => {
            e.preventDefault();
            onOpenExternalApps();
          }}
        >
          <span className="mention-popup-empty-left">
            <IconPuzzle size={14} />
            <span>
              {apps.length === 0
                ? "No external apps connected yet — Browse & connect"
                : `No connected app matching "@${query}" — Manage apps`}
            </span>
          </span>
          <IconExternalLink size={12} />
        </button>
      ) : (
        <div className="mention-popup-list">
          {filtered.map((app, idx) => {
            const matched = matchCatalogAppForConnection(app);
            const favicon = getConnectionFaviconUrl(app, 64);
            return (
              <button
                key={app.id}
                type="button"
                role="option"
                aria-selected={idx === activeIndex}
                className={`mention-popup-item ${idx === activeIndex ? "active" : ""}`}
                onMouseEnter={() => onHoverIndex(idx)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  onSelect(app);
                }}
              >
                <AppLogoAvatar
                  domain={matched?.domain}
                  faviconUrl={favicon}
                  monogram={matched?.monogram ?? app.name.slice(0, 2).toUpperCase()}
                  badgeBg={matched?.badgeBg}
                  badgeFg={matched?.badgeFg}
                  size={24}
                />
                <span className="mention-popup-name">@{app.name}</span>
                <span className="mention-popup-meta">
                  {app.toolCount > 0 ? `${app.toolCount} tools` : app.transport === "stdio" ? "Local MCP" : "Connected"}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
