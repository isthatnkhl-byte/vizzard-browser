export type AgentSkillCategory =
  | "reading"
  | "research"
  | "automation"
  | "scripts"
  | "session";

export interface AgentSkillItem {
  id: string;
  command: string;
  name: string;
  category: AgentSkillCategory;
  description: string;
  usage: string;
  promptTemplate: string;
  modeHint?: "converse" | "research" | "automate";
  builtin: boolean;
  domain?: string;
  runCount?: number;
  kind?: "skill" | "script";
}

export const BUILTIN_AGENT_SKILLS: AgentSkillItem[] = [
  {
    id: "skill-summarize",
    command: "summarize",
    name: "Summarize Page",
    category: "reading",
    description: "Summarize the active tab into clear key takeaways, decisions, and links.",
    usage: "/summarize [optional focus]",
    modeHint: "research",
    builtin: true,
    promptTemplate:
      "Read the active tab thoroughly using tab_read or tab_read_markdown. Produce a crisp, structured summary highlighting main thesis, concrete facts/numbers, action items, and key links.",
  },
  {
    id: "skill-research",
    command: "research",
    name: "Deep Research",
    category: "research",
    description: "Search public sources, inspect top primary links across parallel subagents, and cite findings.",
    usage: "/research <topic or question>",
    modeHint: "research",
    builtin: true,
    promptTemplate:
      "Perform multi-source web research using web_search and fetch_content (or delegate_subagents when inspecting multiple independent sites). Cross-check claims from primary sources and present cited findings cleanly.",
  },
  {
    id: "skill-extract",
    command: "extract",
    name: "Extract Structured Data",
    category: "reading",
    description: "Pull tables, prices, contacts, dates, or specs from the active page or attachments.",
    usage: "/extract <what to extract>",
    modeHint: "research",
    builtin: true,
    promptTemplate:
      "Inspect the active tab (scrolling or paginating if needed via tab_scroll / tab_run) or attached files, and extract the requested entities cleanly into a Markdown table or structured JSON list with zero guessed values.",
  },
  {
    id: "skill-compare",
    command: "compare",
    name: "Compare Open Tabs",
    category: "research",
    description: "Compare open browser tabs side by side on features, pricing, and trade-offs.",
    usage: "/compare [criteria]",
    modeHint: "research",
    builtin: true,
    promptTemplate:
      "Inspect all relevant open web tabs (using delegate_subagents in parallel or tab_read per tab), compare them against consistent criteria, and return a clear decision table with trade-offs.",
  },
  {
    id: "skill-quiz",
    command: "quiz",
    name: "Fast Batch Quiz / MCQ",
    category: "automation",
    description: "Read questions and select answers quickly in a single batched tab_run / learned script.",
    usage: "/quiz [instructions]",
    modeHint: "automate",
    builtin: true,
    promptTemplate:
      "Inspect the quiz/form questions with tab_read, solve the questions accurately, and execute the selections cleanly in a fast batched tab_run step (scrolling if needed). Save a reusable workflow script via save_workflow_script if a similar multi-question pattern repeats.",
  },
  {
    id: "skill-automate",
    command: "automate",
    name: "Autopilot Workflow",
    category: "automation",
    description: "Execute multi-step browser actions carefully, pausing if login or CAPTCHA appears.",
    usage: "/automate <goal>",
    modeHint: "automate",
    builtin: true,
    promptTemplate:
      "Complete the requested multi-step browser workflow autonomously using tab_read, tab_click, tab_type, tab_edit_text, tab_scroll, and tab_run. Pause immediately via handoff tools if credentials, OTP, payment, or CAPTCHAs appear.",
  },
  {
    id: "skill-subagents",
    command: "subagents",
    name: "Parallel Subagents",
    category: "automation",
    description: "Split a broad multi-site task across independent parallel subagents simultaneously.",
    usage: "/subagents <multi-part goal>",
    modeHint: "automate",
    builtin: true,
    promptTemplate:
      "Decompose this goal into clean independent tracks and invoke delegate_subagents so multiple browser subagents run in parallel and merge verified results cleanly.",
  },
  {
    id: "skill-watch",
    command: "watch",
    name: "Watch Page or File",
    category: "automation",
    description: "Create a background task that monitors a URL or local path and alerts on changes.",
    usage: "/watch <url or instruction>",
    modeHint: "automate",
    builtin: true,
    promptTemplate:
      "Set up a persistent background watch using the task tool with a structured wake_check target (url_change or file_exists) and clear completion criteria.",
  },
  {
    id: "skill-translate",
    command: "translate",
    name: "Translate Content",
    category: "reading",
    description: "Translate the active page or selected text accurately into your target language.",
    usage: "/translate [language]",
    modeHint: "converse",
    builtin: true,
    promptTemplate:
      "Read the active tab or provided text and translate it faithfully into the requested target language (defaulting to natural English if omitted), preserving tone and key structure.",
  },
  {
    id: "skill-artifact",
    command: "artifact",
    name: "Artifacts & Websites Vault",
    category: "reading",
    description: "Browse, open, edit, or create files, interactive HTML websites, decks, and sheets stored in /artifact.",
    usage: "/artifact [name to open or new website/file to create]",
    modeHint: "automate",
    builtin: true,
    promptTemplate:
      "Load the documents tool group if needed. Create or update the requested deliverable (interactive HTML website via create_file with .html, Markdown/code via create_file, .docx via create_document, .pptx via create_presentation, or .xlsx via create_spreadsheet) so it is saved automatically into the workspace Artifacts vault (vizzard://artifacts).",
  },
  {
    id: "skill-routine",
    command: "routine",
    name: "Run or Create Routine",
    category: "automation",
    description: "Run one of your saved workspace routines by name or design a new repeatable routine.",
    usage: "/routine [routine name or new workflow goal]",
    modeHint: "automate",
    builtin: true,
    promptTemplate:
      "Check the user's saved workspace routines and memory context. If they named an existing routine, execute its workflow cleanly end-to-end; otherwise design a concise, repeatable routine workflow and confirm if they would like it saved.",
  },
  {
    id: "skill-script",
    command: "script",
    name: "Save or Run Script",
    category: "scripts",
    description: "List, save, or replay fast learned browser automation scripts on the active site.",
    usage: "/script [name or goal]",
    modeHint: "automate",
    builtin: true,
    promptTemplate:
      "Check saved workflow scripts with list_workflow_scripts for the active domain. If a matching script fits, execute it via run_workflow_script; otherwise build a clean tab_run script and save it with save_workflow_script.",
  },
  {
    id: "skill-competitor-matrix",
    command: "competitor-matrix",
    name: "Competitor Matrix",
    category: "research",
    description: "Build a cited feature, pricing, and positioning matrix across competitors.",
    usage: "/competitor-matrix <product or list of competitors>",
    modeHint: "research",
    builtin: true,
    promptTemplate:
      "Research the requested competitors using web_search, fetch_content, and parallel subagents where helpful. Verify pricing, core capabilities, target audience, and differentiators directly from official pages, then deliver a clean Markdown comparison matrix (and offer an .xlsx export via create_spreadsheet).",
  },
  {
    id: "skill-pr-triage",
    command: "pr-triage",
    name: "PR & Issue Triage",
    category: "automation",
    description: "Inspect open pull requests or issues, surface blockers, and draft review notes.",
    usage: "/pr-triage [repo or filter]",
    modeHint: "research",
    builtin: true,
    promptTemplate:
      "Inspect the active repository tab or GitHub PR/issue list using tab_read / tab_find_elements. Categorize items by urgency, CI failures, review blockers, and stale threads, citing exact PR/issue numbers and file paths.",
  },
  {
    id: "skill-debug-page",
    command: "debug-page",
    name: "Debug Live Page",
    category: "automation",
    description: "Inspect DOM structure, interactive controls, and failing network responses on the active tab.",
    usage: "/debug-page [symptom or element]",
    modeHint: "automate",
    builtin: true,
    promptTemplate:
      "Load the advanced_browser tool group if needed. Inspect the active tab with tab_read, tab_find_elements, and tab_responses (capture same-origin JSON and 401/403/429 responses). Identify broken elements, failed API requests, or layout anomalies and provide exact reproduction steps.",
  },
  {
    id: "skill-api-inspect",
    command: "api-inspect",
    name: "Inspect Page APIs",
    category: "automation",
    description: "Capture and summarize same-origin JSON API payloads on the active web app.",
    usage: "/api-inspect [path prefix, e.g. /api/]",
    modeHint: "research",
    builtin: true,
    promptTemplate:
      "Load advanced_browser tools, start tab_responses capture with the requested pathPrefix (if any), trigger or observe the target page action, then read and summarize the captured JSON endpoints, status codes, and response schema cleanly without exposing secrets.",
  },
  {
    id: "skill-inbox-triage",
    command: "inbox-triage",
    name: "Inbox Triage",
    category: "automation",
    description: "Group unread messages by urgency, owner, and suggested next reply.",
    usage: "/inbox-triage [focus or sender]",
    modeHint: "research",
    builtin: true,
    promptTemplate:
      "Inspect the active email/messaging tab (or connected external MCP inbox tools if enabled). Group unread items into Action Needed, Waiting On Others, and FYI, and draft concise reply options without sending anything until explicitly approved.",
  },
  {
    id: "skill-meeting-followup",
    command: "meeting-followup",
    name: "Meeting Follow-Up",
    category: "reading",
    description: "Turn meeting notes or transcripts into owners, deadlines, and a crisp follow-up email.",
    usage: "/meeting-followup [context or recipients]",
    modeHint: "converse",
    builtin: true,
    promptTemplate:
      "Read the active meeting notes/transcript tab or provided text. Extract Decisions, Action Items (Owner + Due Date), Open Risks, and draft a crisp follow-up message ready to review.",
  },
  {
    id: "skill-weekly-status",
    command: "weekly-status",
    name: "Weekly Status Update",
    category: "reading",
    description: "Synthesize shipped work, in-progress tracks, and blockers into an executive update.",
    usage: "/weekly-status [team or project]",
    modeHint: "research",
    builtin: true,
    promptTemplate:
      "Gather updates from the active tracker/tab or open workspace tabs and format a concise BLUF weekly status update with Shipped, In Progress, Metrics, and Blockers/Asks.",
  },
  {
    id: "skill-web-to-sheet",
    command: "web-to-sheet",
    name: "Web Table to Spreadsheet",
    category: "automation",
    description: "Extract structured listings or tables from the web into a clean .xlsx workbook.",
    usage: "/web-to-sheet <what columns to capture>",
    modeHint: "automate",
    builtin: true,
    promptTemplate:
      "Load documents and advanced_browser tools. Extract all visible/paginated rows accurately using tab_read, tab_find_elements, or tab_responses, validate row counts and units, then export a formatted workbook with create_spreadsheet.",
  },
  {
    id: "skill-receipt-bookkeeping",
    command: "receipt-bookkeeping",
    name: "Receipt & Invoice Ledger",
    category: "reading",
    description: "Parse invoices or receipts into vendor, date, tax, currency, and line totals.",
    usage: "/receipt-bookkeeping [optional category rules]",
    modeHint: "research",
    builtin: true,
    promptTemplate:
      "Inspect the active billing/invoice tab or attached receipt files. Extract Vendor, Invoice #, Date, Subtotal, Tax, Total, Currency, and Category into a verified ledger table without inventing missing numbers.",
  },
  {
    id: "skill-draft-brief",
    command: "draft-brief",
    name: "Draft Executive Brief",
    category: "reading",
    description: "Write a sharp, decision-ready memo or Word document (.docx) from live sources.",
    usage: "/draft-brief <topic or audience>",
    modeHint: "research",
    builtin: true,
    promptTemplate:
      "Gather facts from the active tab or requested sources and write a concise BLUF executive brief (Context, Recommendation, Evidence, Risks, Next Steps). If the owner asks for a file, generate a clean .docx via create_document.",
  },
  {
    id: "skill-create-deck",
    command: "create-deck",
    name: "Build Slide Deck",
    category: "automation",
    description: "Turn notes or research into a structured PowerPoint (.pptx) presentation.",
    usage: "/create-deck <topic and slide count>",
    modeHint: "research",
    builtin: true,
    promptTemplate:
      "Load the documents tool group. Synthesize the active tab or research findings into a clear slide-by-slide outline (one key takeaway per slide, concise bullets, data highlights) and build the deck via create_presentation.",
  },
  {
    id: "skill-polish-writing",
    command: "polish-writing",
    name: "Polish Writing",
    category: "reading",
    description: "Tighten clarity, flow, and tone of a draft while preserving the author's voice.",
    usage: "/polish-writing [tone: concise / executive / friendly]",
    modeHint: "converse",
    builtin: true,
    promptTemplate:
      "Read the draft in the active editor or provided text. Return a tighter, clearer revision matching the requested tone (defaulting to crisp and natural) followed by 2-3 brief bullets explaining key edits.",
  },
  {
    id: "skill-seo-audit",
    command: "seo-audit",
    name: "Page SEO & Meta Audit",
    category: "research",
    description: "Audit title, meta description, heading hierarchy, canonical tags, and link health.",
    usage: "/seo-audit [target keyword]",
    modeHint: "research",
    builtin: true,
    promptTemplate:
      "Inspect the active page's DOM structure, title, headings, meta tags, images, and internal links. Report concrete technical SEO findings ranked by impact with exact recommended fixes.",
  },
  {
    id: "skill-release-notes",
    command: "release-notes",
    name: "Draft Release Notes",
    category: "reading",
    description: "Convert commits, PRs, or changelogs into clean user-facing release notes.",
    usage: "/release-notes [version]",
    modeHint: "research",
    builtin: true,
    promptTemplate:
      "Read the active commit/PR list or changelog tab and produce crisp user-facing release notes grouped into Highlights, Improvements, and Bug Fixes with zero internal jargon.",
  },
  {
    id: "skill-fact-check",
    command: "fact-check",
    name: "Verify Claims & Citations",
    category: "research",
    description: "Cross-check key claims on the active page against primary authoritative sources.",
    usage: "/fact-check [specific claim]",
    modeHint: "research",
    builtin: true,
    promptTemplate:
      "Extract the primary factual claims from the active tab (or requested claim), verify each against primary official sources via web_search and fetch_content, and label each as Verified, Needs Context, or Contradicted with citations.",
  },
  {
    id: "skill-job-match",
    command: "job-match",
    name: "Role Fit & Gap Analysis",
    category: "research",
    description: "Compare a job listing against your background/memory and highlight tailored talking points.",
    usage: "/job-match [focus]",
    modeHint: "research",
    builtin: true,
    promptTemplate:
      "Read the active job posting and cross-reference relevant owner background from memory (if available). Summarize Core Requirements, Strong Matches, Gaps to Address, and 3 tailored outreach/resume bullets.",
  },
  {
    id: "skill-price-track",
    command: "price-track",
    name: "Price & Plan Comparison",
    category: "research",
    description: "Compare product prices, hidden fees, shipping, or SaaS tier limits cleanly.",
    usage: "/price-track <item or plan>",
    modeHint: "research",
    builtin: true,
    promptTemplate:
      "Inspect the active product/pricing page and compare tiers or competing merchants via web_search. Highlight effective total cost, billing cadence, limits, and best-value recommendation.",
  },
  {
    id: "skill-table-clean",
    command: "table-clean",
    name: "Normalize & Dedupe Data",
    category: "automation",
    description: "Deduplicate, normalize dates/currencies, and verify totals in messy web tables.",
    usage: "/table-clean [rules]",
    modeHint: "research",
    builtin: true,
    promptTemplate:
      "Extract the table or dataset from the active tab or attachment, normalize dates (ISO-8601), strip duplicate rows, flag missing values explicitly, and present a clean verified table.",
  },
  {
    id: "skill-skills",
    command: "skills",
    name: "List Active Skills",
    category: "session",
    description: "Display all available slash commands, custom skills, and saved workflow scripts.",
    usage: "/skills",
    modeHint: "converse",
    builtin: true,
    promptTemplate: "",
  },
  {
    id: "skill-tasks",
    command: "tasks",
    name: "Inspect Tasks",
    category: "session",
    description: "Show running, queued, and sleeping background tasks in this thread.",
    usage: "/tasks",
    modeHint: "converse",
    builtin: true,
    promptTemplate: "",
  },
  {
    id: "skill-clear",
    command: "clear",
    name: "Clear Chat Thread",
    category: "session",
    description: "Reset the current conversation history and start fresh.",
    usage: "/clear",
    modeHint: "converse",
    builtin: true,
    promptTemplate: "",
  },
  {
    id: "skill-stop",
    command: "stop",
    name: "Stop Active Run",
    category: "session",
    description: "Immediately cancel the running agent turn and release browser control.",
    usage: "/stop",
    modeHint: "converse",
    builtin: true,
    promptTemplate: "",
  },
];

export interface SlashCommandMatch {
  start: number;
  end: number;
  query: string;
}

/**
 * Detects an active `/command` token at the start of the composer input
 * (or right after a newline/space when the user begins typing a command).
 */
export function detectSlashCommand(value: string, cursorPos: number): SlashCommandMatch | null {
  const safeCursor = Math.max(0, Math.min(cursorPos, value.length));
  const prefix = value.slice(0, safeCursor);
  const match = /(?:^|\s)\/([a-zA-Z0-9_-]{0,36})$/.exec(prefix);
  if (!match) return null;
  const full = match[0];
  const slashOffset = full.indexOf("/");
  const start = prefix.length - full.length + slashOffset;
  return {
    start,
    end: safeCursor,
    query: match[1] ?? "",
  };
}

export function applySlashCommand(
  value: string,
  match: SlashCommandMatch,
  command: string,
): { nextValue: string; nextCursor: number } {
  const normalized = command.replace(/^\/+/, "");
  const token = `/${normalized} `;
  const before = value.slice(0, match.start);
  const after = value.slice(match.end).replace(/^\s+/, "");
  const nextValue = `${before}${token}${after}`;
  return {
    nextValue,
    nextCursor: before.length + token.length,
  };
}

export interface ParsedSlashInvocation {
  command: string;
  args: string;
}

export function parseLeadingSlashCommand(rawPrompt: string): ParsedSlashInvocation | null {
  const trimmed = rawPrompt.trim();
  const m = /^\/([a-zA-Z0-9_-]{1,48})(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!m) return null;
  return {
    command: m[1]!.toLowerCase(),
    args: (m[2] ?? "").trim(),
  };
}

const DOMAIN_SKILL_AFFINITY: Array<{ hostRe: RegExp; commands: string[] }> = [
  { hostRe: /(?:^|\.)(?:github\.com|gitlab\.com|bitbucket\.org)$/i, commands: ["pr-triage", "release-notes", "debug-page"] },
  { hostRe: /(?:^|\.)(?:mail\.google\.com|outlook\.live\.com|outlook\.office\.com)$/i, commands: ["inbox-triage", "meeting-followup"] },
  { hostRe: /(?:^|\.)(?:docs\.google\.com|notion\.so|coda\.io)$/i, commands: ["polish-writing", "draft-brief", "meeting-followup"] },
  { hostRe: /(?:^|\.)(?:sheets\.google\.com|airtable\.com)$/i, commands: ["web-to-sheet", "table-clean"] },
  { hostRe: /(?:^|\.)(?:linkedin\.com|greenhouse\.io|lever\.co)$/i, commands: ["job-match", "research"] },
  { hostRe: /(?:^|\.)(?:amazon\.|flipkart\.|bestbuy\.|stripe\.com)$/i, commands: ["price-track", "receipt-bookkeeping"] },
];

/**
 * Recommends up to `limit` context-aware built-in skills based on the active tab URL
 * and optional pinned commands (e.g. from the active companion persona).
 */
export function recommendSkillsForContext(opts: {
  url?: string;
  pinnedCommands?: readonly string[];
  limit?: number;
}): AgentSkillItem[] {
  const limit = Math.max(1, Math.min(12, opts.limit ?? 4));
  const byCmd = new Map(BUILTIN_AGENT_SKILLS.map((s) => [s.command.toLowerCase(), s]));
  const picked: AgentSkillItem[] = [];
  const seen = new Set<string>();
  const add = (cmd: string) => {
    const k = cmd.toLowerCase();
    if (seen.has(k)) return;
    const found = byCmd.get(k);
    if (found) {
      seen.add(k);
      picked.push(found);
    }
  };

  if (opts.url) {
    try {
      const host = new URL(opts.url).hostname.toLowerCase();
      for (const rule of DOMAIN_SKILL_AFFINITY) {
        if (rule.hostRe.test(host)) {
          for (const c of rule.commands) add(c);
        }
      }
    } catch {
      // Non-URL input
    }
  }
  for (const c of opts.pinnedCommands ?? []) add(c);
  for (const fallback of ["summarize", "research", "extract", "compare"]) add(fallback);

  return picked.slice(0, limit);
}

export function expandAgentSkillPrompt(
  skill: Pick<AgentSkillItem, "command" | "name" | "promptTemplate" | "kind" | "domain">,
  args: string,
): string {
  const cleanArgs = args.trim();
  if (skill.kind === "script") {
    return [
      `<agent_skill command="/${skill.command}" kind="workflow_script" name="${skill.name}" domain="${skill.domain ?? "*"}">`,
      `The owner invoked saved workflow script \`/${skill.command}\` (${skill.name}).`,
      `Execute it promptly using \`run_workflow_script({ name: "${skill.command}", tabId })\` on the active/target tab, verify the result, and summarize clearly.`,
      `</agent_skill>`,
      cleanArgs || `Run saved workflow script "${skill.name}" cleanly on the current page.`,
    ].join("\n\n");
  }

  return [
    `<agent_skill command="/${skill.command}" kind="skill" name="${skill.name}">`,
    skill.promptTemplate,
    `</agent_skill>`,
    cleanArgs || `Execute the /${skill.command} skill on the current context.`,
  ].join("\n\n");
}
