import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildControlPopupScript,
  buildCursorOverlayScript,
  inferCursorActivity,
} from "../electron/main/browser/cursorOverlay";
import {
  collectMessageTabPreviews,
  mergeConsecutiveAssistantMessages,
} from "../src/components/AgentTracePrimitives";
import type { ChatMessageView } from "../shared/types";

const rootDir = path.resolve(__dirname, "..");

describe("Reader & Studio scrolling layout invariants", () => {
  it("keeps full height/min-height:0 flex scroll chain across FileReaderPreviewer, DocumentStudio, and viewport panes", () => {
    const appCss = fs.readFileSync(path.join(rootDir, "src/styles/app.css"), "utf8");
    const readerCss = fs.readFileSync(
      path.join(rootDir, "src/components/FileReaderPreviewer.css"),
      "utf8",
    );
    const studioCss = fs.readFileSync(
      path.join(rootDir, "src/components/DocumentStudio.css"),
      "utf8",
    );

    expect(appCss).toMatch(/\.viewport-pane\s*\{[^}]*height:\s*100%/);
    expect(appCss).toMatch(/\.viewport-pane-body\s*\{[^}]*height:\s*100%/);

    expect(readerCss).toMatch(/\.reader-shell\s*\{[^}]*min-height:\s*0/);
    expect(readerCss).toMatch(/\.reader-stage\s*\{[^}]*min-height:\s*0/);
    expect(readerCss).toMatch(/\.reader-stage\s*\{[^}]*overflow-y:\s*auto/);
    expect(readerCss).toMatch(/\.reader-md-container\s*\{[^}]*flex-shrink:\s*0/);
    expect(readerCss).not.toMatch(/\.reader-md-container\s*\{[^}]*overflow:\s*hidden/);
    expect(readerCss).toMatch(/\.reader-docx-paper\s*\{[^}]*flex-shrink:\s*0/);
    expect(readerCss).toMatch(/\.reader-ppt-layout\s*\{[^}]*flex-shrink:\s*0/);
    expect(readerCss).toMatch(/\.reader-sheet-shell\s*\{[^}]*flex-shrink:\s*0/);

    expect(studioCss).toMatch(/\.doc-studio-shell\s*\{[^}]*min-height:\s*0/);
    expect(studioCss).toMatch(/\.doc-studio-stage\s*\{[^}]*min-height:\s*0/);
    expect(studioCss).toMatch(/\.doc-studio-stage\s*\{[^}]*overflow-y:\s*auto/);
    expect(studioCss).toMatch(/\.doc-studio-paper-sheet\s*\{[^}]*flex-shrink:\s*0/);
  });
});

describe("Unified multi-tab preview & created file message merging", () => {
  it("merges consecutive assistant messages preserving all tab previews, favicons, screenshots, and created files while skipping vizzard:// reader tabs", () => {
    const step1: ChatMessageView = {
      id: "m1",
      role: "assistant",
      text: "",
      timestamp: 1000,
      tabPreview: {
        tabId: "t1",
        url: "https://example.com/a",
        title: "Alpha",
        faviconUrl: "https://example.com/favicon.ico",
        screenshotDataUrl: "data:image/jpeg;base64,SHOT1",
        updatedAt: 1005,
      },
      tabPreviews: [
        {
          tabId: "t1",
          url: "https://example.com/a",
          title: "Alpha",
          faviconUrl: "https://example.com/favicon.ico",
          screenshotDataUrl: "data:image/jpeg;base64,SHOT1",
          updatedAt: 1005,
        },
      ],
      createdFiles: [
        {
          filePath: "C:/docs/report.md",
          fileName: "report.md",
          previewUrl: "vizzard://reader?file=report.md",
          kind: "markdown",
          sizeBytes: 1200,
        },
      ],
    };

    const step2: ChatMessageView = {
      id: "m2",
      role: "assistant",
      text: "Done creating your report and comparing both pages.",
      timestamp: 2000,
      tabPreviews: [
        {
          tabId: "t2",
          url: "https://another.org/b",
          title: "Beta",
          faviconUrl: "https://another.org/favicon.png",
          screenshotDataUrl: "data:image/jpeg;base64,SHOT2",
          updatedAt: 2005,
        },
        {
          tabId: "t-internal",
          url: "vizzard://reader?file=report.md",
          title: "Reader",
          updatedAt: 2006,
        },
      ],
      tabPreview: {
        tabId: "t2",
        url: "https://another.org/b",
        title: "Beta",
        faviconUrl: "https://another.org/favicon.png",
        screenshotDataUrl: "data:image/jpeg;base64,SHOT2",
        updatedAt: 2005,
      },
      createdFiles: [
        {
          filePath: "C:/docs/report.md",
          fileName: "report.md",
          previewUrl: "vizzard://reader?file=report.md",
          kind: "markdown",
          sizeBytes: 1200,
        },
        {
          filePath: "C:/docs/deck.pptx",
          fileName: "deck.pptx",
          previewUrl: "vizzard://reader?file=deck.pptx",
          kind: "pptx",
          slideCount: 6,
          sizeBytes: 42000,
        },
      ],
    };

    const merged = mergeConsecutiveAssistantMessages([step1, step2]);
    expect(merged).toHaveLength(1);
    expect(merged[0].createdFiles).toHaveLength(2);
    expect(merged[0].createdFiles?.map((f) => f.fileName)).toEqual(["report.md", "deck.pptx"]);

    const previews = collectMessageTabPreviews(merged[0]);
    expect(previews).toHaveLength(2);
    expect(previews.map((p) => p.tabId)).toEqual(["t1", "t2"]);
    expect(previews[0].screenshotDataUrl).toContain("SHOT1");
    expect(previews[1].screenshotDataUrl).toContain("SHOT2");
  });

  it("promotes latest screenshot onto final bubble even when an earlier assistant step had intermediate text", () => {
    const stepWithIntroText: ChatMessageView = {
      id: "m-intro",
      role: "assistant",
      text: "Opening the page now...",
      timestamp: 1000,
      tabPreviews: [
        {
          tabId: "t1",
          url: "https://example.com",
          title: "Step 1",
          screenshotDataUrl: "data:image/jpeg;base64,SHOT_OLD",
          updatedAt: 1001,
        },
      ],
      tabPreview: {
        tabId: "t1",
        url: "https://example.com",
        title: "Step 1",
        screenshotDataUrl: "data:image/jpeg;base64,SHOT_OLD",
        updatedAt: 1001,
      },
    };
    const finalReply: ChatMessageView = {
      id: "m-final",
      role: "assistant",
      text: "Finished clicking submit!",
      timestamp: 2000,
      tabPreviews: [
        {
          tabId: "t1",
          url: "https://example.com/submitted",
          title: "Submitted",
          screenshotDataUrl: "data:image/jpeg;base64,SHOT_LATEST",
          updatedAt: 2500,
        },
      ],
      tabPreview: {
        tabId: "t1",
        url: "https://example.com/submitted",
        title: "Submitted",
        screenshotDataUrl: "data:image/jpeg;base64,SHOT_LATEST",
        updatedAt: 2500,
      },
    };

    const result = mergeConsecutiveAssistantMessages([stepWithIntroText, finalReply]);
    expect(result).toHaveLength(2);
    expect(result[0].tabPreview).toBeUndefined();
    expect(result[0].tabPreviews).toBeUndefined();
    const previews = collectMessageTabPreviews(result[1]);
    expect(previews).toHaveLength(1);
    expect(previews[0].screenshotDataUrl).toContain("SHOT_LATEST");
  });
});

describe("Smooth AI cursor glide & animated companion state circle", () => {
  it("infers companion activity states cleanly from cursor labels and explicit states", () => {
    expect(inferCursorActivity("Typing", false)).toBe("typing");
    expect(inferCursorActivity("Search web", false)).toBe("searching");
    expect(inferCursorActivity("Scroll down", false)).toBe("reading");
    expect(inferCursorActivity("Thinking", false)).toBe("thinking");
    expect(inferCursorActivity("Click", true)).toBe("clicking");
    expect(inferCursorActivity("Hover", false, "searching")).toBe("searching");
  });

  it("renders a 56px circular real-3D companion badge with smooth RAF glide and zero text pill or fake SVG face", () => {
    const script = buildCursorOverlayScript({
      x: 420,
      y: 260,
      color: "#8b5cf6",
      clicking: true,
      activity: "typing",
      variant: "orin",
      companionName: "Orin",
      frames: {
        typing: ["data:image/webp;base64,FAKE3DFRAME1", "data:image/webp;base64,FAKE3DFRAME2"],
      },
    });

    expect(script).toContain("__vz-avatar");
    expect(script).toContain("width:56px;height:56px");
    expect(script).toContain("__vz-3d-frame");
    expect(script).toContain("FAKE3DFRAME1");
    expect(script).toContain("FAKE3DFRAME2");
    expect(script).toContain("__vzCursorMotion");
    expect(script).toContain("requestAnimationFrame");
    expect(script).toContain("sampleSurface");
    expect(script).toContain('data-surface=\\"dark\\"');
    expect(script).toContain('data-surface=\\"light\\"');
    expect(script).not.toContain("rgba(30,41,59,0.94)");
    expect(script).not.toContain("__vz-tag");
    expect(script).not.toContain("__vz-char-body");
    expect(script).not.toContain("ai cursor");
  });

  it("renders draggable Controlled-by-AI popup without any companion avatar and clears cleanly on human release", () => {
    const agentPopup = buildControlPopupScript({
      visible: true,
      mode: "agent",
      companionName: "Koda",
      color: "#c26b67",
      variant: "koda",
      activity: "searching",
      statusText: "Searching web...",
      pos: { x: 180, y: 24 },
    });

    expect(agentPopup).toContain("__vz-control-popup-host");
    expect(agentPopup).toContain("Controlled by Koda");
    expect(agentPopup).toContain("Searching web...");
    expect(agentPopup).toContain("status-beacon");
    expect(agentPopup).toContain("Take over");
    expect(agentPopup).toContain("__vzOverlayAction");
    expect(agentPopup).toContain("pointerdown");
    expect(agentPopup).not.toContain("avatar-img");
    expect(agentPopup).not.toContain("avatar-ring");
    expect(agentPopup).not.toContain("90fps");

    const takeoverPopup = buildControlPopupScript({
      visible: true,
      mode: "takeover",
      companionName: "Koda",
      color: "#c26b67",
      variant: "koda",
      activity: "idle",
      statusText: "Paused — your turn to interact",
    });
    expect(takeoverPopup).toContain("Handed over to you");
    expect(takeoverPopup).toContain("Hand back");

    const dismissPopup = buildControlPopupScript({
      visible: false,
      mode: "human",
      companionName: "Koda",
      color: "#c26b67",
      variant: "koda",
      activity: "idle",
      statusText: "",
    });
    expect(dismissPopup).toContain("__vz-control-popup-host");
    expect(dismissPopup).toContain("host.remove()");
  });

  it("pauses native WebContentsView overlap via vizzard:modal-overlay when CompanionProfileModal opens", () => {
    const modalTsx = fs.readFileSync(
      path.join(rootDir, "src/components/CompanionProfileModal.tsx"),
      "utf8",
    );
    const appTsx = fs.readFileSync(path.join(rootDir, "src/App.tsx"), "utf8");
    expect(modalTsx).toContain("vizzard:modal-overlay");
    expect(appTsx).toContain("vizzard:modal-overlay");
    expect(appTsx).toContain("modalBackdropThumbs");
  });
});
