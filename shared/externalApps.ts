export type ExternalAppCategoryId =
  | "work_planning"
  | "sales_crm"
  | "communication"
  | "developer"
  | "docs_storage"
  | "automation";

export interface ExternalAppCategoryMeta {
  id: ExternalAppCategoryId;
  label: string;
}

export const EXTERNAL_APP_CATEGORIES: ExternalAppCategoryMeta[] = [
  { id: "work_planning", label: "Work & Planning" },
  { id: "sales_crm", label: "Sales & CRM" },
  { id: "communication", label: "Communication" },
  { id: "developer", label: "Developer & Engineering" },
  { id: "docs_storage", label: "Docs & Storage" },
  { id: "automation", label: "Automation & Data" },
];

/**
 * How Vizzard connects to this external app with minimal user steps:
 * - `oauth_direct`: Click '+' -> launches OAuth sign-in directly inside Vizzard -> connected.
 * - `oauth_or_token`: Supports direct OAuth sign-in OR 1-paste API key / PAT.
 * - `bearer_token`: Single API key / token paste with direct link to token settings.
 * - `stdio_preset`: One-step local MCP preset (`npx`) with guided credential inputs.
 * - `owner_instance`: Self-hosted or per-workspace URL (supports local probing + OAuth/token).
 */
export type ExternalAppAuthStrategy =
  | "oauth_direct"
  | "oauth_or_token"
  | "bearer_token"
  | "stdio_preset"
  | "owner_instance";

export interface ExternalAppStdioEnvField {
  key: string;
  label: string;
  placeholder?: string;
  secret?: boolean;
  optional?: boolean;
  isJsonFile?: boolean;
}

export interface ExternalAppDefinition {
  id: string;
  name: string;
  tagline: string;
  category: ExternalAppCategoryId;
  domain: string;
  monogram: string;
  badgeBg: string;
  badgeFg: string;
  authStrategy: ExternalAppAuthStrategy;
  transport: "http" | "stdio";
  endpoint?: string;
  scopes?: string;
  supportsDcr: boolean;
  docsUrl: string;
  tokenPageUrl?: string;
  tokenLabel?: string;
  tokenPlaceholder?: string;
  setupHint?: string;
  endpointEditable?: boolean;
  endpointPlaceholder?: string;
  pkceConnectorId?: "gmail" | "google_calendar" | "google_drive" | "slack";
  stdioPreset?: {
    command: string;
    args: string[];
    envFields: ExternalAppStdioEnvField[];
  };
  prompts: string[];
}

export const EXTERNAL_APPS_CATALOG: ExternalAppDefinition[] = [
  // Work & Planning
  {
    id: "linear",
    name: "Linear",
    tagline: "Official Linear MCP server for issues, sprints, and cycles",
    category: "work_planning",
    domain: "linear.app",
    monogram: "LN",
    badgeBg: "#5E6AD2",
    badgeFg: "#FFFFFF",
    authStrategy: "oauth_direct",
    transport: "http",
    endpoint: "https://mcp.linear.app/mcp",
    supportsDcr: true,
    docsUrl: "https://linear.app/docs/mcp",
    tokenPageUrl: "https://linear.app/settings/api",
    tokenLabel: "Linear API key",
    tokenPlaceholder: "lin_api_...",
    prompts: [
      "Summarize open high-priority issues assigned to me in Linear",
      "Create a bug issue in Linear for the broken checkout button",
    ],
  },
  {
    id: "notion",
    name: "Notion",
    tagline: "Pages, databases, and team wikis via official Notion MCP",
    category: "work_planning",
    domain: "notion.so",
    monogram: "N",
    badgeBg: "#1F2328",
    badgeFg: "#FFFFFF",
    authStrategy: "oauth_direct",
    transport: "http",
    endpoint: "https://mcp.notion.com/mcp",
    supportsDcr: true,
    docsUrl: "https://developers.notion.com/docs/mcp",
    tokenPageUrl: "https://www.notion.so/profile/integrations",
    tokenLabel: "Notion integration secret",
    tokenPlaceholder: "ntn_...",
    prompts: [
      "Find my Q4 launch notes in Notion and list next action items",
      "Add today's browser research summary to my Product Inbox page",
    ],
  },
  {
    id: "asana",
    name: "Asana",
    tagline: "Projects, tasks, timelines, and status updates",
    category: "work_planning",
    domain: "asana.com",
    monogram: "AS",
    badgeBg: "#F06A6A",
    badgeFg: "#FFFFFF",
    authStrategy: "oauth_direct",
    transport: "http",
    endpoint: "https://mcp.asana.com/sse",
    supportsDcr: true,
    docsUrl: "https://developers.asana.com/docs/mcp-server",
    tokenPageUrl: "https://app.asana.com/0/my-apps",
    tokenLabel: "Asana Personal Access Token",
    tokenPlaceholder: "1/...",
    prompts: [
      "List my overdue Asana tasks and group them by project",
      "Post a Friday progress update on the Sprint board",
    ],
  },
  {
    id: "wrike",
    name: "Wrike",
    tagline: "Tasks, folders, schedules, and cross-team comments",
    category: "work_planning",
    domain: "wrike.com",
    monogram: "WR",
    badgeBg: "#08CF65",
    badgeFg: "#0A2516",
    authStrategy: "oauth_or_token",
    transport: "http",
    endpoint: "https://mcp.wrike.com/mcp",
    supportsDcr: true,
    docsUrl: "https://developers.wrike.com/",
    tokenPageUrl: "https://www.wrike.com/frontend/apps/index.html#/api",
    tokenLabel: "Wrike permanent access token",
    tokenPlaceholder: "eyJ...",
    setupHint: "Try 1-click OAuth first, or paste a Wrike API token.",
    prompts: [
      "Show Wrike tasks due this week across my active folders",
      "Comment on the Design Review task with QA approval notes",
    ],
  },
  {
    id: "jira",
    name: "Jira",
    tagline: "Atlassian Jira issues, boards, and JQL search",
    category: "work_planning",
    domain: "atlassian.com",
    monogram: "JR",
    badgeBg: "#0052CC",
    badgeFg: "#FFFFFF",
    authStrategy: "oauth_direct",
    transport: "http",
    endpoint: "https://mcp.atlassian.com/v1/sse",
    supportsDcr: true,
    docsUrl: "https://developer.atlassian.com/cloud/jira/platform/",
    tokenPageUrl: "https://id.atlassian.com/manage-profile/security/api-tokens",
    tokenLabel: "Atlassian API token",
    prompts: [
      "Search Jira for blockers in the current sprint",
      "Transition issue PROJ-142 to In Review after verifying the PR",
    ],
  },

  // Sales & CRM
  {
    id: "apollo",
    name: "Apollo.io",
    tagline: "B2B contact enrichment, sequences, and outreach intelligence",
    category: "sales_crm",
    domain: "apollo.io",
    monogram: "AP",
    badgeBg: "#6D28D9",
    badgeFg: "#FFFFFF",
    authStrategy: "oauth_or_token",
    transport: "http",
    endpoint: "https://mcp.apollo.io/mcp",
    supportsDcr: true,
    docsUrl: "https://docs.apollo.io/",
    tokenPageUrl: "https://app.apollo.io/#/settings/integrations/api",
    tokenLabel: "Apollo API key",
    tokenPlaceholder: "apollo_...",
    setupHint: "Sign in directly via Apollo OAuth or paste your Apollo API key.",
    prompts: [
      "Enrich contacts from this company page and check current role titles",
      "Summarize recent outreach engagement in Apollo",
    ],
  },
  {
    id: "attio",
    name: "Attio",
    tagline: "Modern CRM objects, deals, notes, and lists",
    category: "sales_crm",
    domain: "attio.com",
    monogram: "AT",
    badgeBg: "#18181B",
    badgeFg: "#FFFFFF",
    authStrategy: "oauth_direct",
    transport: "http",
    endpoint: "https://mcp.attio.com/mcp",
    supportsDcr: true,
    docsUrl: "https://docs.attio.com/",
    tokenPageUrl: "https://app.attio.com/settings/developers",
    tokenLabel: "Attio access token",
    prompts: [
      "Look up recent customer notes for Acme Corp in Attio",
      "Update deal stage and add call summary notes",
    ],
  },
  {
    id: "hubspot",
    name: "HubSpot",
    tagline: "Official HubSpot MCP server for CRM contacts, deals, and tickets",
    category: "sales_crm",
    domain: "hubspot.com",
    monogram: "HS",
    badgeBg: "#FF7A59",
    badgeFg: "#FFFFFF",
    authStrategy: "oauth_direct",
    transport: "http",
    endpoint: "https://mcp.hubspot.com",
    supportsDcr: true,
    docsUrl: "https://developers.hubspot.com/mcp",
    tokenPageUrl: "https://app.hubspot.com/private-apps",
    tokenLabel: "HubSpot Private App token",
    tokenPlaceholder: "pat-na1-...",
    prompts: [
      "Find open deals closing this month in HubSpot",
      "Log a follow-up summary on the active customer record",
    ],
  },
  {
    id: "hunter",
    name: "Hunter.io",
    tagline: "Domain email discovery, verification, and lead lists",
    category: "sales_crm",
    domain: "hunter.io",
    monogram: "HU",
    badgeBg: "#FA532E",
    badgeFg: "#FFFFFF",
    authStrategy: "bearer_token",
    transport: "http",
    endpoint: "https://mcp.hunter.io/mcp",
    endpointEditable: true,
    supportsDcr: false,
    docsUrl: "https://hunter.io/api-documentation",
    tokenPageUrl: "https://hunter.io/api-keys",
    tokenLabel: "Hunter.io API key",
    tokenPlaceholder: "Paste Hunter API key",
    setupHint: "Paste your Hunter API key and confirm the MCP endpoint.",
    prompts: [
      "Verify founder email addresses on this domain via Hunter",
      "Find engineering leadership contacts for the company open in this tab",
    ],
  },
  {
    id: "lusha",
    name: "Lusha",
    tagline: "Direct dials, verified emails, and company intelligence",
    category: "sales_crm",
    domain: "lusha.com",
    monogram: "LU",
    badgeBg: "#5B47FB",
    badgeFg: "#FFFFFF",
    authStrategy: "oauth_or_token",
    transport: "http",
    endpoint: "https://mcp.lusha.com/mcp",
    endpointEditable: true,
    supportsDcr: true,
    docsUrl: "https://docs.lusha.com/",
    tokenPageUrl: "https://dashboard.lusha.com/api",
    tokenLabel: "Lusha API key",
    tokenPlaceholder: "Paste Lusha API key",
    prompts: [
      "Look up company headcount and HQ details in Lusha",
      "Find verified contact information for key buyers",
    ],
  },
  {
    id: "salesforce",
    name: "Salesforce",
    tagline: "CRM accounts, contacts, opportunities, and SOQL insights",
    category: "sales_crm",
    domain: "salesforce.com",
    monogram: "SF",
    badgeBg: "#00A1E0",
    badgeFg: "#FFFFFF",
    authStrategy: "oauth_or_token",
    transport: "http",
    endpoint: "https://mcp.salesforce.com/mcp",
    endpointEditable: true,
    supportsDcr: true,
    docsUrl: "https://developer.salesforce.com/docs",
    tokenPageUrl: "https://login.salesforce.com/",
    tokenLabel: "Salesforce OAuth / session token",
    setupHint: "Sign in with Salesforce OAuth or provide your org MCP URL + token.",
    prompts: [
      "List my open Salesforce opportunities closing this quarter",
      "Summarize the latest account activity on the open customer",
    ],
  },
  {
    id: "zoominfo",
    name: "ZoomInfo",
    tagline: "Official ZoomInfo MCP server for B2B intent and org charts",
    category: "sales_crm",
    domain: "zoominfo.com",
    monogram: "ZI",
    badgeBg: "#E31937",
    badgeFg: "#FFFFFF",
    authStrategy: "oauth_or_token",
    transport: "http",
    endpoint: "https://mcp.zoominfo.com/mcp",
    supportsDcr: true,
    docsUrl: "https://api-docs.zoominfo.com/",
    tokenPageUrl: "https://app.zoominfo.com/",
    tokenLabel: "ZoomInfo access token",
    prompts: [
      "Pull technographic and funding info for the company open in my tab",
      "Check buying intent signals for target accounts",
    ],
  },

  // Communication
  {
    id: "gmail",
    name: "Gmail",
    tagline: "Read unread threads, search inbox, draft and send emails",
    category: "communication",
    domain: "mail.google.com",
    monogram: "GM",
    badgeBg: "#EA4335",
    badgeFg: "#FFFFFF",
    authStrategy: "oauth_or_token",
    transport: "stdio",
    pkceConnectorId: "gmail",
    supportsDcr: false,
    docsUrl: "https://github.com/GongRzhe/Gmail-MCP-Server",
    tokenPageUrl: "https://console.cloud.google.com/apis/credentials",
    setupHint: "Upload your Google OAuth Desktop credentials JSON file (or leave empty if already saved in ~/.gmail-mcp).",
    stdioPreset: {
      command: "npx",
      args: ["-y", "@gongrzhe/server-gmail-autoauth-mcp"],
      envFields: [
        {
          key: "GMAIL_OAUTH_PATH",
          label: "Google OAuth Credentials JSON",
          placeholder: "Upload gcp-oauth.keys.json",
          optional: true,
          isJsonFile: true,
        },
      ],
    },
    prompts: [
      "Summarize my 5 most recent unread emails in Gmail",
      "Draft a concise reply to the latest invoice thread",
    ],
  },
  {
    id: "slack",
    name: "Slack",
    tagline: "Search channels, summarize threads, and post workspace updates",
    category: "communication",
    domain: "slack.com",
    monogram: "SL",
    badgeBg: "#4A154B",
    badgeFg: "#FFFFFF",
    authStrategy: "oauth_or_token",
    transport: "stdio",
    pkceConnectorId: "slack",
    supportsDcr: false,
    docsUrl: "https://github.com/modelcontextprotocol/servers/tree/main/src/slack",
    tokenPageUrl: "https://api.slack.com/apps",
    setupHint: "Paste your Slack Bot Token (xoxb-...) and Workspace Team ID (T...).",
    stdioPreset: {
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-slack"],
      envFields: [
        {
          key: "SLACK_BOT_TOKEN",
          label: "Slack Bot Token",
          placeholder: "xoxb-...",
          secret: true,
        },
        {
          key: "SLACK_TEAM_ID",
          label: "Slack Team ID",
          placeholder: "T01234567",
        },
      ],
    },
    prompts: [
      "Catch me up on unread mentions in #engineering today",
      "Post a link and summary of this page to #product-updates",
    ],
  },
  {
    id: "google_calendar",
    name: "Google Calendar",
    tagline: "Check availability, inspect invites, and schedule events",
    category: "communication",
    domain: "calendar.google.com",
    monogram: "GC",
    badgeBg: "#1A73E8",
    badgeFg: "#FFFFFF",
    authStrategy: "oauth_or_token",
    transport: "stdio",
    pkceConnectorId: "google_calendar",
    supportsDcr: false,
    docsUrl: "https://github.com/nspady/google-calendar-mcp",
    tokenPageUrl: "https://console.cloud.google.com/apis/credentials",
    setupHint: "Upload your Google OAuth Desktop credentials JSON file to connect Google Calendar.",
    stdioPreset: {
      command: "npx",
      args: ["-y", "@cocal/google-calendar-mcp"],
      envFields: [
        {
          key: "GOOGLE_OAUTH_CREDENTIALS",
          label: "Google OAuth Credentials JSON",
          placeholder: "Upload gcp-oauth.keys.json",
          optional: true,
          isJsonFile: true,
        },
      ],
    },
    prompts: [
      "What meetings do I have scheduled tomorrow?",
      "Find a 30-minute free slot this Friday afternoon",
    ],
  },

  // Developer & Engineering
  {
    id: "github",
    name: "GitHub",
    tagline: "Issues, pull requests, diffs, code search, and workflow runs",
    category: "developer",
    domain: "github.com",
    monogram: "GH",
    badgeBg: "#24292F",
    badgeFg: "#FFFFFF",
    authStrategy: "oauth_or_token",
    transport: "http",
    endpoint: "https://api.githubcopilot.com/mcp/",
    supportsDcr: false,
    docsUrl: "https://docs.github.com/en/copilot/how-tos/provide-context/use-mcp",
    tokenPageUrl: "https://github.com/settings/tokens/new?description=Vizzard+MCP&scopes=repo,read:user",
    tokenLabel: "GitHub Personal Access Token (recommended)",
    tokenPlaceholder: "ghp_... or github_pat_...",
    setupHint: "Create or paste a GitHub Personal Access Token for instant 1-step connection.",
    prompts: [
      "List open pull requests assigned to my review on GitHub",
      "Summarize the failing CI logs on the latest commit",
    ],
  },
  {
    id: "figma",
    name: "Figma",
    tagline: "Inspect design specs, tokens, frames, and components via Figma MCP",
    category: "developer",
    domain: "figma.com",
    monogram: "FG",
    badgeBg: "#0ACF83",
    badgeFg: "#06281A",
    authStrategy: "oauth_direct",
    transport: "http",
    endpoint: "https://mcp.figma.com/mcp",
    supportsDcr: true,
    docsUrl: "https://help.figma.com/hc/en-us/articles/32132100833559",
    tokenPageUrl: "https://www.figma.com/developers/api#access-tokens",
    tokenLabel: "Figma Personal Access Token",
    prompts: [
      "Read design variables and spacing tokens from the selected Figma frame",
      "Compare this live webpage against the Figma component spec",
    ],
  },
  {
    id: "sentry",
    name: "Sentry",
    tagline: "Error traces, stack analysis, releases, and regressions",
    category: "developer",
    domain: "sentry.io",
    monogram: "SN",
    badgeBg: "#362D59",
    badgeFg: "#FFFFFF",
    authStrategy: "oauth_direct",
    transport: "http",
    endpoint: "https://mcp.sentry.dev/mcp",
    supportsDcr: true,
    docsUrl: "https://docs.sentry.io/product/sentry-mcp/",
    tokenPageUrl: "https://sentry.io/settings/account/api/auth-tokens/",
    tokenLabel: "Sentry Auth Token",
    prompts: [
      "Show the top 5 unresolved Sentry errors in the past 24 hours",
      "Inspect stacktrace context for the spike in checkout errors",
    ],
  },
  {
    id: "vercel",
    name: "Vercel",
    tagline: "Deployments, build logs, previews, and project domains",
    category: "developer",
    domain: "vercel.com",
    monogram: "VC",
    badgeBg: "#09090B",
    badgeFg: "#FFFFFF",
    authStrategy: "oauth_direct",
    transport: "http",
    endpoint: "https://mcp.vercel.com",
    supportsDcr: true,
    docsUrl: "https://vercel.com/docs/mcp/vercel-mcp",
    tokenPageUrl: "https://vercel.com/account/tokens",
    tokenLabel: "Vercel Access Token",
    prompts: [
      "Check status and logs for the latest Vercel deployment",
      "List recent preview deployment URLs for the frontend repo",
    ],
  },
  {
    id: "supabase",
    name: "Supabase",
    tagline: "Postgres schemas, SQL queries, edge logs, and branches",
    category: "developer",
    domain: "supabase.com",
    monogram: "SB",
    badgeBg: "#3ECF8E",
    badgeFg: "#062A1B",
    authStrategy: "oauth_direct",
    transport: "http",
    endpoint: "https://mcp.supabase.com/mcp",
    supportsDcr: true,
    docsUrl: "https://supabase.com/docs/guides/getting-started/mcp",
    tokenPageUrl: "https://supabase.com/dashboard/account/tokens",
    tokenLabel: "Supabase Access Token",
    prompts: [
      "List tables and RLS policies in my active Supabase project",
      "Run a read-only query checking signups from the past 7 days",
    ],
  },

  // Docs & Storage
  {
    id: "confluence",
    name: "Confluence",
    tagline: "Team specs, runbooks, architecture docs, and decisions",
    category: "docs_storage",
    domain: "atlassian.com",
    monogram: "CF",
    badgeBg: "#0052CC",
    badgeFg: "#FFFFFF",
    authStrategy: "oauth_direct",
    transport: "http",
    endpoint: "https://mcp.atlassian.com/v1/sse",
    supportsDcr: true,
    docsUrl: "https://developer.atlassian.com/",
    tokenPageUrl: "https://id.atlassian.com/manage-profile/security/api-tokens",
    prompts: [
      "Search Confluence for our API authentication runbook",
      "Summarize the release checklist page before shipping",
    ],
  },
  {
    id: "google_drive",
    name: "Google Drive",
    tagline: "Search files, read Docs/Sheets metadata, and manage folders",
    category: "docs_storage",
    domain: "drive.google.com",
    monogram: "GD",
    badgeBg: "#0F9D58",
    badgeFg: "#FFFFFF",
    authStrategy: "oauth_or_token",
    transport: "stdio",
    pkceConnectorId: "google_drive",
    supportsDcr: false,
    docsUrl: "https://github.com/modelcontextprotocol/servers-archived/tree/main/src/gdrive",
    tokenPageUrl: "https://console.cloud.google.com/apis/credentials",
    setupHint: "Upload your Google OAuth Desktop credentials JSON file to connect Google Drive.",
    stdioPreset: {
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-gdrive"],
      envFields: [
        {
          key: "GDRIVE_OAUTH_PATH",
          label: "Google OAuth Credentials JSON",
          placeholder: "Upload gcp-oauth.keys.json",
          optional: true,
          isJsonFile: true,
        },
      ],
    },
    prompts: [
      "Find the Q1 Roadmap spreadsheet in Google Drive",
      "List recently modified files in my Shared Drives",
    ],
  },

  // Automation & Data
  {
    id: "n8n",
    name: "n8n",
    tagline: "Connect your local or cloud n8n instance workflows via MCP",
    category: "automation",
    domain: "n8n.io",
    monogram: "N8",
    badgeBg: "#EA4B71",
    badgeFg: "#FFFFFF",
    authStrategy: "owner_instance",
    transport: "http",
    endpoint: "http://localhost:5678/mcp-server/http",
    endpointEditable: true,
    endpointPlaceholder: "https://your-n8n.example.com/mcp-server/http",
    supportsDcr: true,
    docsUrl: "https://docs.n8n.io/advanced-ai/accessing-n8n-mcp-server/",
    tokenPageUrl: "http://localhost:5678/settings/mcp",
    tokenLabel: "n8n MCP Access Token",
    setupHint: "Vizzard automatically checks if n8n is running locally on port 5678. Use OAuth or paste your n8n MCP token.",
    prompts: [
      "List active workflows exposed on my n8n instance",
      "Trigger the lead-enrichment workflow for the domain open in this tab",
    ],
  },
  {
    id: "stripe",
    name: "Stripe",
    tagline: "Customers, invoices, subscriptions, and payment diagnostics",
    category: "automation",
    domain: "stripe.com",
    monogram: "ST",
    badgeBg: "#635BFF",
    badgeFg: "#FFFFFF",
    authStrategy: "oauth_direct",
    transport: "http",
    endpoint: "https://mcp.stripe.com",
    supportsDcr: true,
    docsUrl: "https://docs.stripe.com/mcp",
    tokenPageUrl: "https://dashboard.stripe.com/apikeys",
    tokenLabel: "Stripe Restricted API Key",
    tokenPlaceholder: "rk_live_... or sk_test_...",
    prompts: [
      "Look up failed invoice charges from today in Stripe",
      "Summarize subscription MRR trends for active plans",
    ],
  },
  {
    id: "zapier",
    name: "Zapier",
    tagline: "Bridge thousands of SaaS triggers using your Zapier MCP URL",
    category: "automation",
    domain: "zapier.com",
    monogram: "ZP",
    badgeBg: "#FF4F00",
    badgeFg: "#FFFFFF",
    authStrategy: "owner_instance",
    transport: "http",
    endpoint: "https://mcp.zapier.com/api/mcp/s/",
    endpointEditable: true,
    endpointPlaceholder: "https://mcp.zapier.com/api/mcp/s/<your-server-id>/mcp",
    supportsDcr: true,
    docsUrl: "https://zapier.com/mcp",
    tokenPageUrl: "https://mcp.zapier.com/",
    tokenLabel: "Zapier MCP Bearer Token (if required)",
    setupHint: "Open Zapier MCP to copy your personal server URL, then sign in or paste the token.",
    prompts: [
      "List enabled Zapier MCP actions available for my workspace",
      "Send the extracted table rows into my configured CRM Zap",
    ],
  },
];

export function matchCatalogAppForConnection(connection: {
  name: string;
  endpoint: string;
}): ExternalAppDefinition | undefined {
  const endpointNorm = connection.endpoint.trim().toLowerCase().replace(/\/+$/, "");
  const nameNorm = connection.name.trim().toLowerCase();

  for (const app of EXTERNAL_APPS_CATALOG) {
    if (app.endpoint) {
      const appEp = app.endpoint.trim().toLowerCase().replace(/\/+$/, "");
      if (endpointNorm === appEp) return app;
      try {
        const a = new URL(endpointNorm);
        const b = new URL(appEp);
        if (a.host === b.host && a.pathname.replace(/\/+$/, "") === b.pathname.replace(/\/+$/, "")) {
          return app;
        }
      } catch {
        // Ignore non-URL endpoints (e.g., stdio://)
      }
    }
    if (app.stdioPreset && endpointNorm.startsWith("stdio://")) {
      const pkg = app.stdioPreset.args.find((arg) => arg.includes("/") || arg.startsWith("@") || arg.includes("mcp"));
      if (pkg && endpointNorm.includes(pkg.toLowerCase())) {
        return app;
      }
    }
  }

  return EXTERNAL_APPS_CATALOG.find(
    (app) => app.id === nameNorm || app.name.toLowerCase() === nameNorm,
  );
}

export function getExternalAppFaviconUrl(_domain: string, _size = 64): string {
  // Never leak connected SaaS or self-hosted MCP domains to Google S2 favicons outside workspace VPN/Tor.
  return "";
}

export function getConnectionFaviconUrl(
  _connection: { name: string; endpoint: string },
  _size = 64,
): string | undefined {
  return undefined;
}
