import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  EXTERNAL_APPS_CATALOG,
  EXTERNAL_APP_CATEGORIES,
  getConnectionFaviconUrl,
  matchCatalogAppForConnection,
  type ExternalAppCategoryId,
  type ExternalAppDefinition,
} from "../../shared/externalApps";
import { AppLogoAvatar } from "./AppMentionComposerPopup";
import {
  IconBot,
  IconCheck,
  IconClose,
  IconCommand,
  IconExternalLink,
  IconFileText,
  IconFolder,
  IconKey,
  IconLayers,
  IconLock,
  IconPlus,
  IconPuzzle,
  IconReload,
  IconSearch,
  IconSettings,
  IconSliders,
  IconTerminal,
  IconUser,
} from "./Icons";

export interface McpConnectionSummaryUi {
  id: string;
  name: string;
  endpoint: string;
  transport?: "http" | "stdio";
  authType: "none" | "bearer" | "oauth";
  status: string;
  toolCount: number;
  error?: string;
}

export interface McpToolSummaryUi {
  name: string;
  description?: string;
  readOnly: boolean;
}

interface ExternalAppsPageProps {
  onNavigate: (url: string) => void;
  onLaunchPrompt?: (prompt: string) => void;
  isIncognito?: boolean;
  connectedGoogleEmail?: string | null;
}

type FilterMode = "all" | "connected" | "one_click" | ExternalAppCategoryId;

function renderCategoryIcon(category: ExternalAppCategoryId): React.ReactNode {
  switch (category) {
    case "work_planning":
      return <IconLayers size={14} />;
    case "sales_crm":
      return <IconUser size={14} />;
    case "communication":
      return <IconCommand size={14} />;
    case "developer":
      return <IconTerminal size={14} />;
    case "docs_storage":
      return <IconFileText size={14} />;
    case "automation":
      return <IconPuzzle size={14} />;
  }
}

function parseCommandArgs(raw: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let inToken = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        args.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (inToken) args.push(current);
  return args;
}

function parseEnvLines(raw: string): Record<string, string> | undefined {
  const env: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) {
      throw new Error(`Invalid environment line "${trimmed.slice(0, 40)}". Use KEY=VALUE format.`);
    }
    const key = trimmed.slice(0, eq).trim();
    env[key] = trimmed.slice(eq + 1);
  }
  return Object.keys(env).length > 0 ? env : undefined;
}

export const ExternalAppsPage: React.FC<ExternalAppsPageProps> = ({
  onNavigate,
  onLaunchPrompt,
  isIncognito = false,
  connectedGoogleEmail,
}) => {
  const api = typeof window !== "undefined" ? window.vizzardAPI : undefined;

  const [connections, setConnections] = useState<McpConnectionSummaryUi[]>([]);
  const [search, setSearch] = useState<string>("");
  const [filter, setFilter] = useState<FilterMode>("all");
  const [filterMenuOpen, setFilterMenuOpen] = useState<boolean>(false);

  // Active click-to-connect modal state
  const [connectApp, setConnectApp] = useState<ExternalAppDefinition | null>(null);
  const [connectTab, setConnectTab] = useState<"oauth" | "token" | "stdio">("oauth");
  const [connectPhase, setConnectPhase] = useState<"idle" | "authorizing" | "connected">("idle");
  const [connectEndpoint, setConnectEndpoint] = useState<string>("");
  const [connectToken, setConnectToken] = useState<string>("");
  const [connectClientId, setConnectClientId] = useState<string>("");
  const [connectClientSecret, setConnectClientSecret] = useState<string>("");
  const [connectShowOAuthAppFields, setConnectShowOAuthAppFields] = useState<boolean>(false);
  const [connectEnvValues, setConnectEnvValues] = useState<Record<string, string>>({});
  const [connectManualJsonKeys, setConnectManualJsonKeys] = useState<Record<string, boolean>>({});
  const [connectError, setConnectError] = useState<string>("");
  const [n8nLocalDetected, setN8nLocalDetected] = useState<boolean>(false);
  const [lastConnectedSummary, setLastConnectedSummary] = useState<McpConnectionSummaryUi | null>(null);

  // Connected app details modal state
  const [inspectConnection, setInspectConnection] = useState<McpConnectionSummaryUi | null>(null);
  const [inspectApp, setInspectApp] = useState<ExternalAppDefinition | null>(null);
  const [inspectTools, setInspectTools] = useState<McpToolSummaryUi[]>([]);
  const [inspectToolsLoading, setInspectToolsLoading] = useState<boolean>(false);
  const [inspectToolSearch, setInspectToolSearch] = useState<string>("");
  const [inspectError, setInspectError] = useState<string>("");

  // Custom MCP modal state
  const [customOpen, setCustomOpen] = useState<boolean>(false);
  const [customBusy, setCustomBusy] = useState<boolean>(false);
  const [customError, setCustomError] = useState<string>("");
  const [customCopiedCallback, setCustomCopiedCallback] = useState<boolean>(false);
  const [customDraft, setCustomDraft] = useState({
    name: "",
    transport: "http" as "http" | "stdio",
    endpoint: "",
    authType: "oauth" as "oauth" | "bearer" | "none",
    token: "",
    scopes: "",
    requiresClientId: false,
    clientId: "",
    clientSecret: "",
    command: "npx",
    argsText: "",
    envText: "",
    cwd: "",
  });

  const refreshConnections = useCallback(async () => {
    if (!api) return;
    try {
      const list = await api.invoke("mcp:connections-list", {});
      if (Array.isArray(list)) {
        setConnections(list as McpConnectionSummaryUi[]);
      }
    } catch {
      // Non-fatal
    }
  }, [api]);

  useEffect(() => {
    void refreshConnections();
    if (!api?.subscribeState) return;
    const unsubscribe = api.subscribeState("mcp.connections", (snap) => {
      if (snap && Array.isArray(snap.connections)) {
        setConnections(snap.connections as McpConnectionSummaryUi[]);
      }
    });
    return () => {
      unsubscribe?.();
    };
  }, [api, refreshConnections]);

  const connectionsByAppId = useMemo(() => {
    const map = new Map<string, McpConnectionSummaryUi>();
    for (const conn of connections) {
      const matched = matchCatalogAppForConnection(conn);
      if (matched && !map.has(matched.id)) {
        map.set(matched.id, conn);
      }
    }
    return map;
  }, [connections]);

  const customConnections = useMemo(() => {
    return connections.filter((conn) => !matchCatalogAppForConnection(conn));
  }, [connections]);

  const filteredCategories = useMemo(() => {
    const q = search.trim().toLowerCase();
    return EXTERNAL_APP_CATEGORIES.filter((cat) => {
      if (
        filter !== "all" &&
        filter !== "connected" &&
        filter !== "one_click" &&
        filter !== cat.id
      ) {
        return false;
      }
      return true;
    })
      .map((cat) => {
        const apps = EXTERNAL_APPS_CATALOG.filter((app) => {
          if (app.category !== cat.id) return false;
          const isConnected = connectionsByAppId.has(app.id);
          if (filter === "connected" && !isConnected) return false;
          if (
            filter === "one_click" &&
            app.authStrategy !== "oauth_direct" &&
            app.authStrategy !== "oauth_or_token"
          ) {
            return false;
          }
          if (!q) return true;
          return (
            app.name.toLowerCase().includes(q) ||
            app.tagline.toLowerCase().includes(q) ||
            cat.label.toLowerCase().includes(q)
          );
        });
        return { category: cat, apps };
      })
      .filter((section) => section.apps.length > 0);
  }, [connectionsByAppId, filter, search]);

  const openInspectModal = useCallback(
    async (conn: McpConnectionSummaryUi, app: ExternalAppDefinition | null) => {
      setInspectConnection(conn);
      setInspectApp(app);
      setInspectTools([]);
      setInspectToolSearch("");
      setInspectError("");
      if (!api) return;
      setInspectToolsLoading(true);
      try {
        const tools = await api.invoke("mcp:connections-tools", { id: conn.id });
        if (Array.isArray(tools)) {
          setInspectTools(tools as McpToolSummaryUi[]);
        }
      } catch (err) {
        setInspectError(err instanceof Error ? err.message : "Could not inspect MCP tools.");
        await refreshConnections();
      } finally {
        setInspectToolsLoading(false);
      }
    },
    [api],
  );

  const runDirectOAuthConnect = useCallback(
    async (
      app: ExternalAppDefinition,
      opts?: { endpoint?: string; clientId?: string; clientSecret?: string; existingId?: string },
    ) => {
      if (!api) return;
      const endpoint = (opts?.endpoint ?? app.endpoint ?? "").trim();
      if (!endpoint) {
        setConnectError("Enter a valid MCP server URL for this service.");
        setConnectPhase("idle");
        return;
      }
      setConnectPhase("authorizing");
      setConnectError("");
      try {
        const summary = (await api.invoke("mcp:connections-add", {
          ...(opts?.existingId ? { id: opts.existingId } : {}),
          name: app.name,
          transport: "http",
          endpoint,
          authType: "oauth",
          ...(app.scopes ? { scopes: app.scopes } : {}),
          ...(opts?.clientId?.trim() ? { clientId: opts.clientId.trim() } : {}),
          ...(opts?.clientSecret ? { clientSecret: opts.clientSecret } : {}),
        })) as McpConnectionSummaryUi;
        await refreshConnections();
        setLastConnectedSummary(summary);
        setConnectPhase("connected");
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : "Could not authorize this app.";
        setConnectPhase("idle");
        if (rawMsg.includes("CLIENT_ID_REQUIRED")) {
          setConnectError(
            "This app's MCP server requires either an API token or a pre-registered OAuth Client ID.",
          );
          if (app.tokenPageUrl) {
            setConnectTab("token");
          } else {
            setConnectShowOAuthAppFields(true);
          }
        } else {
          setConnectError(rawMsg.replace(/^CLIENT_ID_REQUIRED:\s*/, ""));
        }
      }
    },
    [api, refreshConnections],
  );

  const handleCatalogCardClick = useCallback(
    (app: ExternalAppDefinition) => {
      if (isIncognito) return;
      const existing = connectionsByAppId.get(app.id);
      if (existing) {
        void openInspectModal(existing, app);
        return;
      }

      setConnectApp(app);
      setConnectError("");
      setConnectToken("");
      setConnectClientId("");
      setConnectClientSecret("");
      setConnectEnvValues({});
      setLastConnectedSummary(null);
      setN8nLocalDetected(false);
      setConnectEndpoint(app.endpoint ?? "");

      if (app.authStrategy === "oauth_direct") {
        setConnectTab("oauth");
        setConnectShowOAuthAppFields(false);
        void runDirectOAuthConnect(app);
        return;
      }

      if (app.authStrategy === "stdio_preset") {
        setConnectTab("stdio");
        setConnectPhase("idle");
        setConnectShowOAuthAppFields(false);
        return;
      }

      if (app.authStrategy === "bearer_token") {
        setConnectTab("token");
        setConnectPhase("idle");
        setConnectShowOAuthAppFields(false);
        return;
      }

      if (app.authStrategy === "oauth_or_token") {
        setConnectTab(app.pkceConnectorId || app.supportsDcr ? "oauth" : "token");
        setConnectPhase("idle");
        setConnectShowOAuthAppFields(Boolean(app.pkceConnectorId));
        return;
      }

      // owner_instance (e.g. n8n, Zapier)
      setConnectTab("oauth");
      setConnectPhase("idle");
      setConnectShowOAuthAppFields(false);
      if (app.id === "n8n" && api) {
        void api
          .invoke("mcp:probe-local-n8n", {})
          .then((res) => {
            const probe = res as { found?: boolean; endpoint?: string } | undefined;
            if (probe?.found && probe.endpoint) {
              setN8nLocalDetected(true);
              setConnectEndpoint(probe.endpoint);
            }
          })
          .catch(() => {});
      }
    },
    [api, connectionsByAppId, isIncognito, openInspectModal, runDirectOAuthConnect],
  );

  const handleCancelConnecting = useCallback(async () => {
    if (api && connectPhase === "authorizing") {
      await api.invoke("mcp:connections-cancel", {}).catch(() => {});
    }
    setConnectPhase("idle");
    setConnectApp(null);
    setConnectError("");
  }, [api, connectPhase]);

  const handleSubmitConnectModal = async () => {
    if (!api || !connectApp) return;
    setConnectError("");

    if (connectTab === "oauth") {
      if (connectApp.pkceConnectorId) {
        setConnectPhase("authorizing");
        try {
          await api.invoke("mcp:pkce-connect", {
            connectorId: connectApp.pkceConnectorId,
            ...(connectClientId.trim() ? { clientId: connectClientId.trim() } : {}),
            ...(connectClientSecret.trim() ? { clientSecret: connectClientSecret.trim() } : {}),
          });
          setConnectPhase("connected");
          setLastConnectedSummary({
            id: connectApp.id,
            name: connectApp.name,
            endpoint: `pkce://${connectApp.pkceConnectorId}`,
            authType: "oauth",
            status: "connected",
            toolCount: 1,
          });
        } catch (err) {
          setConnectPhase("idle");
          setConnectError(err instanceof Error ? err.message : String(err));
        }
        return;
      }
      await runDirectOAuthConnect(connectApp, {
        endpoint: connectEndpoint,
        clientId: connectClientId,
        clientSecret: connectClientSecret,
      });
      return;
    }

    if (connectTab === "token") {
      if (!connectToken.trim()) {
        setConnectError(`Paste your ${connectApp.tokenLabel ?? "API token"} to connect.`);
        return;
      }
      setConnectPhase("authorizing");
      try {
        const summary = (await api.invoke("mcp:connections-add", {
          name: connectApp.name,
          transport: "http",
          endpoint: connectEndpoint.trim(),
          authType: "bearer",
          token: connectToken.trim(),
        })) as McpConnectionSummaryUi;
        await refreshConnections();
        setConnectToken("");
        setLastConnectedSummary(summary);
        setConnectPhase("connected");
      } catch (err) {
        setConnectPhase("idle");
        setConnectError(err instanceof Error ? err.message : "Could not verify bearer token.");
      }
      return;
    }

    // stdio_preset
    if (!connectApp.stdioPreset) return;
    const missingRequired = connectApp.stdioPreset.envFields.find(
      (f) => !f.optional && !(connectEnvValues[f.key] ?? "").trim(),
    );
    if (missingRequired) {
      setConnectError(`Enter ${missingRequired.label} to connect ${connectApp.name}.`);
      return;
    }
    const env: Record<string, string> = {};
    for (const f of connectApp.stdioPreset.envFields) {
      const val = (connectEnvValues[f.key] ?? "").trim();
      if (val) env[f.key] = val;
    }
    setConnectPhase("authorizing");
    try {
      const summary = (await api.invoke("mcp:connections-add", {
        name: connectApp.name,
        transport: "stdio",
        authType: "none",
        command: connectApp.stdioPreset.command,
        args: connectApp.stdioPreset.args,
        ...(Object.keys(env).length > 0 ? { env } : {}),
      })) as McpConnectionSummaryUi;
      await refreshConnections();
      setConnectEnvValues({});
      setLastConnectedSummary(summary);
      setConnectPhase("connected");
    } catch (err) {
      setConnectPhase("idle");
      setConnectError(err instanceof Error ? err.message : "Could not start local MCP server.");
    }
  };

  const handleRefreshInspectTools = async () => {
    if (!api || !inspectConnection) return;
    setInspectToolsLoading(true);
    setInspectError("");
    try {
      const tools = await api.invoke("mcp:connections-tools", {
        id: inspectConnection.id,
        refresh: true,
      });
      if (Array.isArray(tools)) setInspectTools(tools as McpToolSummaryUi[]);
      await refreshConnections();
    } catch (err) {
      setInspectError(err instanceof Error ? err.message : "Failed to refresh tools.");
    } finally {
      setInspectToolsLoading(false);
    }
  };

  const handleReconnectInspect = async () => {
    if (!api || !inspectConnection) return;
    const conn = inspectConnection;
    const matched = inspectApp ?? matchCatalogAppForConnection(conn);
    setInspectConnection(null);
    if (conn.authType === "oauth" && !conn.endpoint.startsWith("stdio://")) {
      const syntheticApp: ExternalAppDefinition = matched ?? {
        id: conn.id,
        name: conn.name,
        tagline: conn.endpoint,
        category: "automation",
        domain: "",
        monogram: conn.name.slice(0, 2).toUpperCase(),
        badgeBg: "#27272a",
        badgeFg: "#ffffff",
        authStrategy: "oauth_direct",
        transport: "http",
        endpoint: conn.endpoint,
        supportsDcr: true,
        docsUrl: conn.endpoint,
        prompts: [],
      };
      setConnectApp(syntheticApp);
      setConnectEndpoint(conn.endpoint);
      setConnectTab("oauth");
      setConnectError("");
      setConnectClientId("");
      setConnectClientSecret("");
      setConnectShowOAuthAppFields(false);
      setLastConnectedSummary(null);
      await runDirectOAuthConnect(syntheticApp, {
        endpoint: conn.endpoint,
        existingId: conn.id,
      });
    } else if (matched) {
      handleCatalogCardClick(matched);
    }
  };

  const handleDisconnectInspect = async () => {
    if (!api || !inspectConnection) return;
    try {
      await api.invoke("mcp:connections-remove", { id: inspectConnection.id });
      setInspectConnection(null);
      await refreshConnections();
    } catch (err) {
      setInspectError(err instanceof Error ? err.message : "Failed to disconnect service.");
    }
  };

  const handleAddCustomMcp = async () => {
    if (!api) return;
    setCustomBusy(true);
    setCustomError("");
    try {
      if (customDraft.transport === "stdio") {
        const args = parseCommandArgs(customDraft.argsText);
        const env = parseEnvLines(customDraft.envText);
        await api.invoke("mcp:connections-add", {
          name: customDraft.name.trim(),
          transport: "stdio",
          authType: "none",
          command: customDraft.command.trim(),
          ...(args.length > 0 ? { args } : {}),
          ...(env ? { env } : {}),
          ...(customDraft.cwd.trim() ? { cwd: customDraft.cwd.trim() } : {}),
        });
      } else {
        await api.invoke("mcp:connections-add", {
          name: customDraft.name.trim(),
          transport: "http",
          endpoint: customDraft.endpoint.trim(),
          authType: customDraft.authType,
          ...(customDraft.authType === "bearer" && customDraft.token.trim()
            ? { token: customDraft.token.trim() }
            : {}),
          ...(customDraft.authType === "oauth" && customDraft.scopes.trim()
            ? { scopes: customDraft.scopes.trim() }
            : {}),
          ...(customDraft.authType === "oauth" &&
          customDraft.requiresClientId &&
          customDraft.clientId.trim()
            ? { clientId: customDraft.clientId.trim() }
            : {}),
          ...(customDraft.authType === "oauth" &&
          customDraft.requiresClientId &&
          customDraft.clientSecret
            ? { clientSecret: customDraft.clientSecret }
            : {}),
        });
      }
      await refreshConnections();
      setCustomOpen(false);
      setCustomDraft({
        name: "",
        transport: "http",
        endpoint: "",
        authType: "oauth",
        token: "",
        scopes: "",
        requiresClientId: false,
        clientId: "",
        clientSecret: "",
        command: "npx",
        argsText: "",
        envText: "",
        cwd: "",
      });
    } catch (err) {
      setCustomError(err instanceof Error ? err.message : "Could not connect custom MCP service.");
    } finally {
      setCustomBusy(false);
    }
  };

  const copyCallbackUri = () => {
    void navigator.clipboard?.writeText("http://127.0.0.1:43124/oauth/callback");
    setCustomCopiedCallback(true);
    setTimeout(() => setCustomCopiedCallback(false), 1800);
  };

  const pickJsonCredentialsFile = async (fieldKey: string, title?: string) => {
    if (!api) return;
    try {
      const picked = (await api.invoke("mcp:pick-json-file", {
        ...(title ? { title } : {}),
      })) as { canceled?: boolean; filePath?: string } | undefined;
      if (picked && !picked.canceled && picked.filePath) {
        setConnectEnvValues((prev) => ({ ...prev, [fieldKey]: picked.filePath! }));
      }
    } catch {
      // Non-fatal
    }
  };

  const pickJsonIntoCustomEnv = async () => {
    if (!api) return;
    try {
      const picked = (await api.invoke("mcp:pick-json-file", {
        title: "Upload Credentials JSON File",
      })) as { canceled?: boolean; filePath?: string } | undefined;
      if (picked && !picked.canceled && picked.filePath) {
        setCustomDraft((d) => ({
          ...d,
          envText: d.envText.trim()
            ? `${d.envText.trim()}\nGOOGLE_OAUTH_CREDENTIALS=${picked.filePath}`
            : `GOOGLE_OAUTH_CREDENTIALS=${picked.filePath}`,
        }));
      }
    } catch {
      // Non-fatal
    }
  };

  const connectedCount = connections.length;
  const visibleInspectTools = useMemo(() => {
    const q = inspectToolSearch.trim().toLowerCase();
    if (!q) return inspectTools;
    return inspectTools.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        (t.description && t.description.toLowerCase().includes(q)),
    );
  }, [inspectToolSearch, inspectTools]);

  return (
    <div className="extapps-page">
      <div className="extapps-shell">
        {/* Top Header */}
        <header className="extapps-header">
          <div className="extapps-header-left">
            <h1 className="extapps-title">External Apps</h1>
            <p className="extapps-subtitle">
              {connectedCount === 0
                ? "Connect your apps in one click so Vizzard AI can read context and act across your tools."
                : `${connectedCount} ${connectedCount === 1 ? "app" : "apps"} connected. Browse and connect more apps below.`}
            </p>
          </div>
          <div className="extapps-header-actions">
            {connectedCount > 0 && (
              <button
                type="button"
                className="extapps-ghost-btn"
                onClick={() => onNavigate("vizzard://chat")}
              >
                <IconBot size={14} />
                <span>Open Chat</span>
              </button>
            )}
            <button
              type="button"
              className="extapps-ghost-btn"
              onClick={() => onNavigate("https://modelcontextprotocol.io/docs/getting-started/intro")}
            >
              <span>Open Docs</span>
              <IconExternalLink size={12} />
            </button>
            <button
              type="button"
              className="extapps-primary-btn"
              disabled={isIncognito}
              onClick={() => {
                setCustomError("");
                setCustomOpen(true);
              }}
            >
              <IconPlus size={14} />
              <span>Add Custom MCP</span>
            </button>
          </div>
        </header>

        {isIncognito && (
          <div className="extapps-banner-warn">
            External Apps and credentialed MCP connectors are disabled in Incognito sessions.
          </div>
        )}

        {/* Search + Filter Toolbar */}
        <div className="extapps-toolbar">
          <div className="extapps-search-wrap">
            <IconSearch size={15} />
            <input
              type="text"
              className="extapps-search-input"
              placeholder="Search apps..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {search && (
              <button
                type="button"
                className="extapps-search-clear"
                aria-label="Clear search"
                onClick={() => setSearch("")}
              >
                <IconClose size={12} />
              </button>
            )}
          </div>
          <div className="extapps-filter-wrap">
            <button
              type="button"
              className={`extapps-filter-btn ${filter !== "all" ? "active" : ""}`}
              aria-label="Filter apps"
              onClick={() => setFilterMenuOpen((v) => !v)}
            >
              <IconSliders size={15} />
            </button>
            {filterMenuOpen && (
              <div className="extapps-filter-menu" role="menu">
                {[
                  { id: "all" as const, label: "All apps" },
                  { id: "connected" as const, label: `Connected (${connectedCount})` },
                  { id: "one_click" as const, label: "1-Click OAuth" },
                  ...EXTERNAL_APP_CATEGORIES.map((c) => ({ id: c.id, label: c.label })),
                ].map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={filter === item.id}
                    className={`extapps-filter-option ${filter === item.id ? "active" : ""}`}
                    onClick={() => {
                      setFilter(item.id);
                      setFilterMenuOpen(false);
                    }}
                  >
                    <span>{item.label}</span>
                    {filter === item.id && <IconCheck size={13} />}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Custom Connected Servers (non-catalog connections added via Custom MCP) */}
        {customConnections.length > 0 && (filter === "all" || filter === "connected") && (
          <section className="extapps-section">
            <h2 className="extapps-section-title">
              <IconSettings size={14} />
              <span>Custom &amp; Local MCP Servers</span>
            </h2>
            <div className="extapps-grid">
              {customConnections
                .filter((conn) => {
                  const q = search.trim().toLowerCase();
                  if (!q) return true;
                  return (
                    conn.name.toLowerCase().includes(q) ||
                    conn.endpoint.toLowerCase().includes(q)
                  );
                })
                .map((conn) => (
                  <button
                    key={conn.id}
                    type="button"
                    className="extapps-card connected"
                    onClick={() => void openInspectModal(conn, null)}
                  >
                    <AppLogoAvatar
                      faviconUrl={getConnectionFaviconUrl(conn, 64)}
                      monogram={conn.name.slice(0, 2).toUpperCase()}
                      badgeBg="#27272A"
                      badgeFg="#F4F4F5"
                    />
                    <div className="extapps-card-body">
                      <div className="extapps-card-name">{conn.name}</div>
                      <div className="extapps-card-desc">
                        {conn.error
                          ? conn.error
                          : conn.status === "connected"
                            ? `${conn.toolCount} tools ready • ${conn.transport === "stdio" ? "Local stdio" : conn.authType.toUpperCase()}`
                            : conn.status === "connecting"
                              ? "Connecting..."
                              : `Saved • click to load tools (${conn.transport === "stdio" ? "Local stdio" : conn.authType.toUpperCase()})`}
                      </div>
                    </div>
                    <div className={`extapps-card-action ${conn.error ? "warn" : conn.status === "connected" ? "done" : ""}`}>
                      {conn.error ? "Fix" : conn.status === "connected" ? "Connected" : conn.status === "connecting" ? "..." : "Verify"}
                    </div>
                  </button>
                ))}
            </div>
          </section>
        )}

        {/* Categorized Catalog Sections */}
        {filteredCategories.length === 0 ? (
          <div className="extapps-empty">
            <div className="extapps-empty-title">No matching external apps</div>
            <div className="extapps-empty-desc">
              Try a different search or click Add Custom MCP to connect any remote or local MCP server.
            </div>
            <button
              type="button"
              className="extapps-primary-btn"
              onClick={() => {
                setSearch("");
                setFilter("all");
              }}
            >
              Reset filters
            </button>
          </div>
        ) : (
          filteredCategories.map(({ category, apps }) => (
            <section key={category.id} className="extapps-section">
              <h2 className="extapps-section-title">
                {renderCategoryIcon(category.id)}
                <span>{category.label}</span>
              </h2>
              <div className="extapps-grid">
                {apps.map((app) => {
                  const connected = connectionsByAppId.get(app.id);
                  return (
                    <button
                      key={app.id}
                      type="button"
                      className={`extapps-card ${connected ? "connected" : ""}`}
                      disabled={isIncognito}
                      onClick={() => handleCatalogCardClick(app)}
                    >
                      <AppLogoAvatar
                        domain={app.domain}
                        monogram={app.monogram}
                        badgeBg={app.badgeBg}
                        badgeFg={app.badgeFg}
                      />
                      <div className="extapps-card-body">
                        <div className="extapps-card-name">{app.name}</div>
                        <div className="extapps-card-desc">
                          {connected
                            ? connected.error
                              ? `Needs attention: ${connected.error}`
                              : connected.status === "connected"
                                ? `${connected.toolCount} tools ready • ${app.tagline}`
                                : connected.status === "connecting"
                                  ? `Connecting... • ${app.tagline}`
                                  : `Saved • click to connect & verify tools`
                            : app.tagline}
                        </div>
                      </div>
                      <div
                        className={`extapps-card-action ${
                          connected
                            ? connected.error
                              ? "warn"
                              : connected.status === "connected"
                                ? "done"
                                : ""
                            : ""
                        }`}
                        aria-hidden="true"
                      >
                        {connected ? (
                          connected.error ? (
                            "Fix"
                          ) : connected.status === "connected" ? (
                            <IconCheck size={14} />
                          ) : (
                            "Verify"
                          )
                        ) : (
                          <IconPlus size={15} />
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>
          ))
        )}
      </div>

      {/* 1-Click Connect / Auth Modal */}
      {connectApp && (
        <div
          className="extapps-modal-backdrop"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && connectPhase !== "authorizing") {
              void handleCancelConnecting();
            }
          }}
        >
          <div className="extapps-modal" role="dialog" aria-modal="true" aria-label={`Connect ${connectApp.name}`}>
            <div className="extapps-modal-head">
              <div className="extapps-modal-title-row">
                <AppLogoAvatar
                  domain={connectApp.domain}
                  monogram={connectApp.monogram}
                  badgeBg={connectApp.badgeBg}
                  badgeFg={connectApp.badgeFg}
                />
                <div>
                  <h2 className="extapps-modal-title">
                    {connectPhase === "connected" ? `${connectApp.name} connected` : `Connect ${connectApp.name}`}
                  </h2>
                  <p className="extapps-modal-sub">{connectApp.tagline}</p>
                </div>
              </div>
              <button
                type="button"
                className="icon-btn"
                aria-label="Close dialog"
                onClick={() => void handleCancelConnecting()}
              >
                <IconClose size={14} />
              </button>
            </div>

            {connectPhase === "authorizing" ? (
              <div className="extapps-auth-waiting">
                <div className="extapps-spinner" aria-hidden="true" />
                <div className="extapps-auth-waiting-title">Waiting for sign-in...</div>
                <p className="extapps-auth-waiting-desc">
                  Finish signing in inside your default system browser (Chrome, Edge, etc.). As
                  soon as you approve access, your {connectApp.name} MCP tools will connect
                  automatically.
                </p>
                <div className="extapps-modal-footer">
                  <button
                    type="button"
                    className="extapps-ghost-btn"
                    onClick={() => void handleCancelConnecting()}
                  >
                    Cancel sign-in
                  </button>
                </div>
              </div>
            ) : connectPhase === "connected" ? (
              <div className="extapps-auth-success">
                <div className="extapps-success-pill">
                  <IconCheck size={14} />
                  <span>
                    Connected • {lastConnectedSummary?.toolCount ?? 0} tools discovered
                  </span>
                </div>
                {connectApp.prompts.length > 0 && (
                  <div className="extapps-prompts-box">
                    <div className="extapps-field-label">Try asking your agent:</div>
                    {connectApp.prompts.map((p) => (
                      <button
                        key={p}
                        type="button"
                        className="extapps-prompt-chip"
                        onClick={() => {
                          setConnectApp(null);
                          if (onLaunchPrompt) onLaunchPrompt(p);
                          else onNavigate("vizzard://chat");
                        }}
                      >
                        <span>{p}</span>
                        <IconExternalLink size={12} />
                      </button>
                    ))}
                  </div>
                )}
                <div className="extapps-modal-footer">
                  <button
                    type="button"
                    className="extapps-ghost-btn"
                    onClick={() => setConnectApp(null)}
                  >
                    Done
                  </button>
                  <button
                    type="button"
                    className="extapps-primary-btn"
                    onClick={() => {
                      setConnectApp(null);
                      onNavigate("vizzard://chat");
                    }}
                  >
                    Open Agent Chat
                  </button>
                </div>
              </div>
            ) : (
              <div className="extapps-modal-body">
                {n8nLocalDetected && connectApp.id === "n8n" && (
                  <div className="extapps-banner-ok">
                    Detected local n8n instance at http://127.0.0.1:5678/mcp-server/http
                  </div>
                )}

                {connectedGoogleEmail &&
                  ["gmail", "google_calendar", "google_drive"].includes(connectApp.id) && (
                    <div className="extapps-banner-info">
                      Signed in Chrome Profile: <strong>{connectedGoogleEmail}</strong>
                    </div>
                  )}

                {connectApp.setupHint && (
                  <p className="extapps-hint-text">{connectApp.setupHint}</p>
                )}

                {/* Mode switcher when multiple auth modes apply */}
                {(connectApp.authStrategy === "oauth_or_token" ||
                  connectApp.authStrategy === "owner_instance" ||
                  connectApp.authStrategy === "oauth_direct") && (
                  <div className="extapps-seg-tabs">
                    <button
                      type="button"
                      className={`extapps-seg-tab ${connectTab === "oauth" ? "active" : ""}`}
                      onClick={() => setConnectTab("oauth")}
                    >
                      1-Click OAuth Sign-In
                    </button>
                    <button
                      type="button"
                      className={`extapps-seg-tab ${connectTab === (connectApp.transport === "stdio" ? "stdio" : "token") ? "active" : ""}`}
                      onClick={() => setConnectTab(connectApp.transport === "stdio" ? "stdio" : "token")}
                    >
                      {connectApp.transport === "stdio" ? "Local MCP Preset" : "API Token / Key"}
                    </button>
                  </div>
                )}

                {connectApp.transport === "http" &&
                  (connectApp.endpointEditable ||
                    connectApp.authStrategy === "owner_instance" ||
                    !connectApp.endpoint) && (
                    <label className="extapps-field">
                      <span className="extapps-field-label">MCP server URL</span>
                      <input
                        className="field-input"
                        placeholder={connectApp.endpointPlaceholder ?? "https://service.example.com/mcp"}
                        value={connectEndpoint}
                        onChange={(e) => setConnectEndpoint(e.target.value)}
                      />
                    </label>
                  )}

                {connectTab === "oauth" && (
                  <div className="extapps-oauth-box">
                    <div className="extapps-oauth-endpoint">
                      <IconLock size={13} />
                      <span>{connectEndpoint || connectApp.endpoint}</span>
                    </div>

                    <button
                      type="button"
                      className="extapps-inline-link"
                      onClick={() => setConnectShowOAuthAppFields((v) => !v)}
                    >
                      {connectShowOAuthAppFields
                        ? "Hide custom Client ID fields"
                        : "Have your own OAuth Client ID?"}
                    </button>

                    {connectShowOAuthAppFields && (
                      <div className="extapps-field-group">
                        <label className="extapps-field">
                          <span className="extapps-field-label">OAuth Client ID</span>
                          <input
                            className="field-input"
                            value={connectClientId}
                            onChange={(e) => setConnectClientId(e.target.value)}
                            placeholder="Optional if provider supports automatic registration"
                          />
                        </label>
                        <label className="extapps-field">
                          <span className="extapps-field-label">OAuth Client Secret (optional)</span>
                          <input
                            className="field-input"
                            type="password"
                            autoComplete="new-password"
                            value={connectClientSecret}
                            onChange={(e) => setConnectClientSecret(e.target.value)}
                          />
                        </label>
                        <div className="extapps-callback-row">
                          <span>Callback URL: http://127.0.0.1:43124/oauth/callback</span>
                          <button type="button" className="extapps-inline-link" onClick={copyCallbackUri}>
                            {customCopiedCallback ? "Copied" : "Copy"}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {connectTab === "token" && (
                  <div className="extapps-field-group">
                    {connectApp.tokenPageUrl && (
                      <button
                        type="button"
                        className="extapps-token-guide-btn"
                        onClick={() => onNavigate(connectApp.tokenPageUrl!)}
                      >
                        <IconKey size={13} />
                        <span>Get {connectApp.name} token in a new tab</span>
                        <IconExternalLink size={12} />
                      </button>
                    )}
                    <label className="extapps-field">
                      <span className="extapps-field-label">
                        {connectApp.tokenLabel ?? "API Key or Bearer Token"}
                      </span>
                      <input
                        className="field-input"
                        type="password"
                        autoComplete="new-password"
                        placeholder={connectApp.tokenPlaceholder ?? "Paste your token"}
                        value={connectToken}
                        onChange={(e) => setConnectToken(e.target.value)}
                      />
                    </label>
                  </div>
                )}

                {connectTab === "stdio" && connectApp.stdioPreset && (
                  <div className="extapps-field-group">
                    {connectApp.tokenPageUrl && (
                      <button
                        type="button"
                        className="extapps-token-guide-btn"
                        onClick={() => onNavigate(connectApp.tokenPageUrl!)}
                      >
                        <IconKey size={13} />
                        <span>Open {connectApp.name} credentials page</span>
                        <IconExternalLink size={12} />
                      </button>
                    )}
                    {connectApp.stdioPreset.envFields.map((field) => {
                      const val = connectEnvValues[field.key] ?? "";
                      const fileBase = val ? val.split(/[\\/]/).pop() : "";
                      const manualMode = connectManualJsonKeys[field.key] === true;
                      if (field.isJsonFile) {
                        return (
                          <div key={field.key} className="extapps-field">
                            <div className="extapps-field-label-row">
                              <span className="extapps-field-label">{field.label}</span>
                              <button
                                type="button"
                                className="extapps-inline-link"
                                onClick={() =>
                                  setConnectManualJsonKeys((prev) => ({
                                    ...prev,
                                    [field.key]: !prev[field.key],
                                  }))
                                }
                              >
                                {manualMode ? "Use file upload" : "Enter path manually"}
                              </button>
                            </div>
                            {manualMode ? (
                              <input
                                className="field-input"
                                type="text"
                                autoComplete="off"
                                placeholder="Select or paste JSON credentials path"
                                value={val}
                                onChange={(e) =>
                                  setConnectEnvValues((prev) => ({
                                    ...prev,
                                    [field.key]: e.target.value,
                                  }))
                                }
                              />
                            ) : (
                              <div className="extapps-upload-box">
                                <button
                                  type="button"
                                  className="extapps-upload-btn"
                                  onClick={() =>
                                    void pickJsonCredentialsFile(
                                      field.key,
                                      `Upload ${connectApp.name} Credentials JSON`,
                                    )
                                  }
                                >
                                  <IconFolder size={14} />
                                  <span>
                                    {fileBase ? `Uploaded: ${fileBase}` : "Upload JSON file..."}
                                  </span>
                                </button>
                                {val && (
                                  <button
                                    type="button"
                                    className="extapps-upload-clear"
                                    aria-label="Clear uploaded file"
                                    onClick={() =>
                                      setConnectEnvValues((prev) => ({
                                        ...prev,
                                        [field.key]: "",
                                      }))
                                    }
                                  >
                                    <IconClose size={12} />
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      }
                      return (
                        <label key={field.key} className="extapps-field">
                          <span className="extapps-field-label">{field.label}</span>
                          <input
                            className="field-input"
                            type={field.secret ? "password" : "text"}
                            autoComplete="off"
                            placeholder={field.placeholder ?? ""}
                            value={val}
                            onChange={(e) =>
                              setConnectEnvValues((prev) => ({
                                ...prev,
                                [field.key]: e.target.value,
                              }))
                            }
                          />
                        </label>
                      );
                    })}
                    <div className="extapps-stdio-preview">
                      <IconTerminal size={12} />
                      <span>
                        {connectApp.stdioPreset.command} {connectApp.stdioPreset.args.join(" ")}
                      </span>
                    </div>
                  </div>
                )}

                {connectError && <div className="extapps-error">{connectError}</div>}

                <div className="extapps-modal-footer">
                  <button
                    type="button"
                    className="extapps-ghost-btn"
                    onClick={() => onNavigate(connectApp.docsUrl)}
                  >
                    <span>Setup guide</span>
                    <IconExternalLink size={12} />
                  </button>
                  <div style={{ display: "flex", gap: 8 }}>
                    <button
                      type="button"
                      className="extapps-ghost-btn"
                      onClick={() => void handleCancelConnecting()}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="extapps-primary-btn"
                      onClick={() => void handleSubmitConnectModal()}
                    >
                      {connectTab === "oauth" ? `Sign in with ${connectApp.name}` : `Connect ${connectApp.name}`}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Connected App Tools & Manage Modal */}
      {inspectConnection && (
        <div
          className="extapps-modal-backdrop"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setInspectConnection(null);
          }}
        >
          <div className="extapps-modal wide" role="dialog" aria-modal="true" aria-label={inspectConnection.name}>
            <div className="extapps-modal-head">
              <div className="extapps-modal-title-row">
                <AppLogoAvatar
                  domain={inspectApp?.domain}
                  faviconUrl={getConnectionFaviconUrl(inspectConnection, 64)}
                  monogram={inspectApp?.monogram ?? inspectConnection.name.slice(0, 2).toUpperCase()}
                  badgeBg={inspectApp?.badgeBg ?? "#27272A"}
                  badgeFg={inspectApp?.badgeFg ?? "#FFFFFF"}
                />
                <div>
                  <h2 className="extapps-modal-title">{inspectConnection.name}</h2>
                  <p className="extapps-modal-sub">{inspectConnection.endpoint}</p>
                </div>
              </div>
              <button
                type="button"
                className="icon-btn"
                aria-label="Close"
                onClick={() => setInspectConnection(null)}
              >
                <IconClose size={14} />
              </button>
            </div>

            <div className="extapps-inspect-meta">
              <span className={`extapps-status-pill ${inspectConnection.error ? "warn" : "ok"}`}>
                {inspectConnection.error ? "Attention needed" : "Connected"}
              </span>
              <span className="extapps-meta-pill">
                {inspectTools.length || inspectConnection.toolCount} tools
              </span>
              <span className="extapps-meta-pill">
                {inspectConnection.transport === "stdio" ? "Local stdio" : inspectConnection.authType.toUpperCase()}
              </span>
            </div>

            {inspectConnection.error && (
              <div className="extapps-error">{inspectConnection.error}</div>
            )}
            {inspectError && <div className="extapps-error">{inspectError}</div>}

            <div className="extapps-search-wrap compact">
              <IconSearch size={13} />
              <input
                type="text"
                className="extapps-search-input"
                placeholder="Filter tools..."
                value={inspectToolSearch}
                onChange={(e) => setInspectToolSearch(e.target.value)}
              />
            </div>

            <div className="extapps-tools-list">
              {inspectToolsLoading ? (
                <div className="extapps-tools-empty">Discovering MCP tools...</div>
              ) : visibleInspectTools.length === 0 ? (
                <div className="extapps-tools-empty">
                  {inspectTools.length === 0 ? "No tools exposed by this server yet." : "No tools match your filter."}
                </div>
              ) : (
                visibleInspectTools.map((tool) => (
                  <div key={tool.name} className="extapps-tool-row">
                    <div className="extapps-tool-head">
                      <code className="extapps-tool-name">{tool.name}</code>
                      <span className={`extapps-tool-badge ${tool.readOnly ? "read" : "write"}`}>
                        {tool.readOnly ? "Read" : "Write (Approval)"}
                      </span>
                    </div>
                    {tool.description && (
                      <div className="extapps-tool-desc">{tool.description}</div>
                    )}
                  </div>
                ))
              )}
            </div>

            <div className="extapps-modal-footer">
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  type="button"
                  className="extapps-ghost-btn"
                  disabled={inspectToolsLoading}
                  onClick={() => void handleRefreshInspectTools()}
                >
                  <IconReload size={13} />
                  <span>Refresh tools</span>
                </button>
                <button
                  type="button"
                  className="extapps-ghost-btn"
                  onClick={() => void handleReconnectInspect()}
                >
                  <span>Reconnect</span>
                </button>
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  type="button"
                  className="extapps-danger-btn"
                  onClick={() => void handleDisconnectInspect()}
                >
                  Disconnect
                </button>
                <button
                  type="button"
                  className="extapps-primary-btn"
                  onClick={() => {
                    setInspectConnection(null);
                    onNavigate("vizzard://chat");
                  }}
                >
                  Use in Chat
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* + Add Custom MCP Modal */}
      {customOpen && (
        <div
          className="extapps-modal-backdrop"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !customBusy) setCustomOpen(false);
          }}
        >
          <div className="extapps-modal wide" role="dialog" aria-modal="true" aria-label="Add Custom MCP Server">
            <div className="extapps-modal-head">
              <div>
                <h2 className="extapps-modal-title">Add Custom MCP Server</h2>
                <p className="extapps-modal-sub">
                  Connect any remote Streamable HTTP / SSE server or local stdio MCP command.
                </p>
              </div>
              <button
                type="button"
                className="icon-btn"
                aria-label="Close"
                onClick={() => !customBusy && setCustomOpen(false)}
              >
                <IconClose size={14} />
              </button>
            </div>

            <div className="extapps-seg-tabs">
              <button
                type="button"
                className={`extapps-seg-tab ${customDraft.transport === "http" ? "active" : ""}`}
                onClick={() => setCustomDraft((d) => ({ ...d, transport: "http" }))}
              >
                Remote Server (HTTPS / SSE)
              </button>
              <button
                type="button"
                className={`extapps-seg-tab ${customDraft.transport === "stdio" ? "active" : ""}`}
                onClick={() => setCustomDraft((d) => ({ ...d, transport: "stdio" }))}
              >
                Local Command (Stdio)
              </button>
            </div>

            <div className="extapps-modal-body">
              <label className="extapps-field">
                <span className="extapps-field-label">Name</span>
                <input
                  className="field-input"
                  placeholder={customDraft.transport === "stdio" ? "Local Filesystem MCP" : "My Team MCP"}
                  value={customDraft.name}
                  onChange={(e) => setCustomDraft((d) => ({ ...d, name: e.target.value }))}
                />
              </label>

              {customDraft.transport === "http" ? (
                <>
                  <label className="extapps-field">
                    <span className="extapps-field-label">MCP Server URL</span>
                    <input
                      className="field-input"
                      placeholder="https://mcp.example.com/mcp"
                      value={customDraft.endpoint}
                      onChange={(e) => setCustomDraft((d) => ({ ...d, endpoint: e.target.value }))}
                    />
                  </label>

                  <label className="extapps-field">
                    <span className="extapps-field-label">Authentication</span>
                    <select
                      className="field-input"
                      value={customDraft.authType}
                      onChange={(e) =>
                        setCustomDraft((d) => ({
                          ...d,
                          authType: e.target.value as "oauth" | "bearer" | "none",
                        }))
                      }
                    >
                      <option value="oauth">OAuth 2.1 (Auto-Discovery + PKCE)</option>
                      <option value="bearer">Bearer Token / API Key</option>
                      <option value="none">No Authentication</option>
                    </select>
                  </label>

                  {customDraft.authType === "bearer" && (
                    <label className="extapps-field">
                      <span className="extapps-field-label">Bearer Token</span>
                      <input
                        className="field-input"
                        type="password"
                        autoComplete="new-password"
                        value={customDraft.token}
                        onChange={(e) => setCustomDraft((d) => ({ ...d, token: e.target.value }))}
                      />
                    </label>
                  )}

                  {customDraft.authType === "oauth" && (
                    <>
                      <label className="extapps-check-row">
                        <input
                          type="checkbox"
                          checked={customDraft.requiresClientId}
                          onChange={(e) =>
                            setCustomDraft((d) => ({ ...d, requiresClientId: e.target.checked }))
                          }
                        />
                        <span>This server requires a static OAuth Client ID</span>
                      </label>

                      {customDraft.requiresClientId && (
                        <div className="extapps-field-group">
                          <label className="extapps-field">
                            <span className="extapps-field-label">Client ID</span>
                            <input
                              className="field-input"
                              value={customDraft.clientId}
                              onChange={(e) =>
                                setCustomDraft((d) => ({ ...d, clientId: e.target.value }))
                              }
                            />
                          </label>
                          <label className="extapps-field">
                            <span className="extapps-field-label">Client Secret (optional)</span>
                            <input
                              className="field-input"
                              type="password"
                              autoComplete="new-password"
                              value={customDraft.clientSecret}
                              onChange={(e) =>
                                setCustomDraft((d) => ({ ...d, clientSecret: e.target.value }))
                              }
                            />
                          </label>
                          <label className="extapps-field">
                            <span className="extapps-field-label">Scopes (optional)</span>
                            <input
                              className="field-input"
                              placeholder="read write"
                              value={customDraft.scopes}
                              onChange={(e) =>
                                setCustomDraft((d) => ({ ...d, scopes: e.target.value }))
                              }
                            />
                          </label>
                        </div>
                      )}

                      <div className="extapps-callback-row">
                        <span>Redirect URI: http://127.0.0.1:43124/oauth/callback</span>
                        <button type="button" className="extapps-inline-link" onClick={copyCallbackUri}>
                          {customCopiedCallback ? "Copied" : "Copy"}
                        </button>
                      </div>
                    </>
                  )}
                </>
              ) : (
                <>
                  <div className="extapps-two-col">
                    <label className="extapps-field">
                      <span className="extapps-field-label">Command</span>
                      <input
                        className="field-input"
                        placeholder="npx"
                        value={customDraft.command}
                        onChange={(e) => setCustomDraft((d) => ({ ...d, command: e.target.value }))}
                      />
                    </label>
                    <label className="extapps-field">
                      <span className="extapps-field-label">Working Directory (optional)</span>
                      <input
                        className="field-input"
                        placeholder="C:\\Users\\..."
                        value={customDraft.cwd}
                        onChange={(e) => setCustomDraft((d) => ({ ...d, cwd: e.target.value }))}
                      />
                    </label>
                  </div>
                  <label className="extapps-field">
                    <span className="extapps-field-label">Arguments</span>
                    <input
                      className="field-input"
                      placeholder="-y @modelcontextprotocol/server-filesystem C:\\Users\\..."
                      value={customDraft.argsText}
                      onChange={(e) => setCustomDraft((d) => ({ ...d, argsText: e.target.value }))}
                    />
                  </label>
                  <div className="extapps-field">
                    <div className="extapps-field-label-row">
                      <span className="extapps-field-label">Environment Variables (KEY=VALUE per line)</span>
                      <button
                        type="button"
                        className="extapps-inline-link"
                        onClick={() => void pickJsonIntoCustomEnv()}
                      >
                        + Upload JSON credentials
                      </button>
                    </div>
                    <textarea
                      className="field-input"
                      rows={3}
                      placeholder={"API_KEY=...\nWORKSPACE_ID=..."}
                      value={customDraft.envText}
                      onChange={(e) => setCustomDraft((d) => ({ ...d, envText: e.target.value }))}
                    />
                  </div>
                </>
              )}

              {customError && <div className="extapps-error">{customError}</div>}

              <div className="extapps-modal-footer">
                <span className="extapps-hint-text">
                  Encrypted at rest via OS credential storage.
                </span>
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    type="button"
                    className="extapps-ghost-btn"
                    disabled={customBusy}
                    onClick={() => setCustomOpen(false)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="extapps-primary-btn"
                    disabled={
                      customBusy ||
                      !customDraft.name.trim() ||
                      (customDraft.transport === "stdio"
                        ? !customDraft.command.trim()
                        : !customDraft.endpoint.trim() ||
                          (customDraft.authType === "bearer" && !customDraft.token.trim()))
                    }
                    onClick={() => void handleAddCustomMcp()}
                  >
                    {customBusy ? "Connecting..." : "Connect MCP"}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
