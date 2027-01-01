import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import * as THREE from "three";
import type { ChatLoopState } from "../shared/types";
import {
  deriveCompanionActivity,
  formatCompanionActivityLabel,
} from "../src/three/companionActivity";
import {
  applyRigActivityProps,
  buildCompanionRig,
  COMPANION_ANIMATION_SETS,
  COMPANION_PRESETS,
  updateCompanionAnimation,
} from "../src/three/companionModels";
import {
  registerPaintedCompanionGeometry,
  type PaintedMiraRig,
} from "../src/three/paintedMiraRig";

function loadGlbPositionsOnly(glbPath: string): THREE.BufferGeometry {
  const buf = fs.readFileSync(glbPath);
  expect(buf.readUInt32LE(0)).toBe(0x46546c67); // "glTF" magic
  const jsonLen = buf.readUInt32LE(12);
  const gltf = JSON.parse(buf.toString("utf8", 20, 20 + jsonLen)) as {
    meshes: Array<{ primitives: Array<{ attributes: { POSITION: number } }> }>;
    accessors: Array<{ bufferView: number; byteOffset?: number; count: number }>;
    bufferViews: Array<{ byteOffset?: number }>;
  };
  const binStart = 20 + jsonLen + 8;
  const posAcc = gltf.accessors[gltf.meshes[0]!.primitives[0]!.attributes.POSITION]!;
  const bv = gltf.bufferViews[posAcc.bufferView]!;
  const start = binStart + (bv.byteOffset ?? 0) + (posAcc.byteOffset ?? 0);
  const floats = new Float32Array(posAcc.count * 3);
  for (let i = 0; i < floats.length; i++) {
    floats[i] = buf.readFloatLE(start + i * 4);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(floats, 3));
  return geo;
}

function makeChatState(
  overrides: Partial<Pick<ChatLoopState, "status" | "messages">>
): Pick<ChatLoopState, "status" | "messages"> {
  return {
    status: "idle",
    messages: [],
    ...overrides,
  };
}

describe("Companion Activity Derivation & Rigging", () => {
  beforeAll(() => {
    const geo = loadGlbPositionsOnly(path.resolve(process.cwd(), "public/companions/koda.glb"));
    expect(geo.attributes.position.count).toBeGreaterThan(1000);
    registerPaintedCompanionGeometry("koda", geo, null);
    expect(fs.existsSync(path.resolve(process.cwd(), "public/companions/mira.glb"))).toBe(false);
  });

  it("maps active tool calls and loop states to the right companion activity", () => {
    expect(deriveCompanionActivity(makeChatState({ status: "idle" }))).toBe("idle");
    expect(deriveCompanionActivity(makeChatState({ status: "waiting_user" }))).toBe("waiting");

    expect(
      deriveCompanionActivity(
        makeChatState({
          status: "running",
          messages: [
            {
              id: "m1",
              role: "assistant",
              text: "",
              thinkingText: "Planning steps",
              streaming: true,
              timestamp: 1,
            },
          ],
        })
      )
    ).toBe("thinking");

    const cases: Array<[string, ReturnType<typeof deriveCompanionActivity>]> = [
      ["web_search", "searching"],
      ["tab_find", "searching"],
      ["memory_search", "searching"],
      ["tab_type", "typing"],
      ["tab_fill", "typing"],
      ["tab_click", "typing"],
      ["tab_run", "typing"],
      ["tab_evaluate", "typing"],
      ["local_files_write", "typing"],
      ["local_files_edit", "typing"],
      ["tab_read", "reading"],
      ["tab_read_markdown", "reading"],
      ["local_files_read", "reading"],
      ["tab_diff", "reading"],
      ["fetch_content", "reading"],
      ["tab_screenshot", "reading"],
    ];

    for (const [toolName, expectedActivity] of cases) {
      const actual = deriveCompanionActivity(
        makeChatState({
          status: "running",
          messages: [
            {
              id: `msg-${toolName}`,
              role: "assistant",
              text: "",
              streaming: true,
              timestamp: 1,
              toolCalls: [
                {
                  id: "tc-1",
                  name: toolName,
                  input: {},
                  status: "running",
                  startedAt: 1,
                },
              ],
            },
          ],
        })
      );
      expect(actual).toBe(expectedActivity);
    }

    expect(formatCompanionActivityLabel("searching")).toBe("Searching");
    expect(formatCompanionActivityLabel("typing")).toBe("Writing & Running");
    expect(formatCompanionActivityLabel("reading")).toBe("Reading Pages");
    expect(formatCompanionActivityLabel("thinking")).toBe("Thinking");
    expect(formatCompanionActivityLabel("waiting")).toBe("Needs Input");
    expect(formatCompanionActivityLabel("greet")).toBe("Greeting");
    expect(formatCompanionActivityLabel("celebrate")).toBe("Celebrating");
    expect(formatCompanionActivityLabel("idle")).toBe("Standby");
  });

  it("exposes only Koda and steps all painted animation sets cleanly", () => {
    expect(COMPANION_PRESETS.map((p) => p.id)).toEqual(["koda"]);
    for (const preset of COMPANION_PRESETS) {
      for (const pose of ["full", "bust"] as const) {
        const built = buildCompanionRig(preset.id, "idle", pose);
        expect(built.isPending).toBeFalsy();
        if (built.rig.kind !== "painted_mira") {
          throw new Error("Expected painted Koda rig");
        }
        const rig: PaintedMiraRig = built.rig;

        // Initially standing straight with no active prop clutter
        expect(rig.bones.ThighL.rotation.x).toBeCloseTo(0, 3);
        expect(rig.bones.ThighR.rotation.x).toBeCloseTo(0, 3);
        expect(rig.keyboardGroup.visible).toBe(false);
        expect(rig.bookGroup.visible).toBe(false);
        expect(rig.magGroup.visible).toBe(false);
        expect(rig.webGroup.visible).toBe(false);
        expect(rig.sparkleGroup.visible).toBe(false);

        for (const anim of COMPANION_ANIMATION_SETS) {
          applyRigActivityProps(rig, anim.id);
          updateCompanionAnimation(rig, 2.2, 0.016, 0.2, -0.1, 0, 0, true, false);
        }

        applyRigActivityProps(rig, "searching");
        expect(rig.magGroup.visible).toBe(true);
        expect(rig.webGroup.visible).toBe(true);
        expect(rig.keyboardGroup.visible).toBe(false);
        expect(rig.bookGroup.visible).toBe(false);
        expect(rig.sparkleGroup.visible).toBe(false);

        applyRigActivityProps(rig, "typing");
        expect(rig.keyboardGroup.visible).toBe(true);
        expect(rig.magGroup.visible).toBe(false);

        applyRigActivityProps(rig, "reading");
        expect(rig.bookGroup.visible).toBe(true);
        expect(rig.keyboardGroup.visible).toBe(false);

        applyRigActivityProps(rig, "thinking");
        expect(rig.sparkleGroup.visible).toBe(false);
        expect(rig.bookGroup.visible).toBe(false);

        applyRigActivityProps(rig, "celebrate");
        expect(rig.sparkleGroup.visible).toBe(false);
        updateCompanionAnimation(rig, 4.1, 0.016, 0, 0, 0, 0, false, false);

        applyRigActivityProps(rig, "waiting");
        updateCompanionAnimation(rig, 5.4, 0.016, 0, 0, 0, 0, false, false);

        built.dispose();
      }
    }
  });

  it("animates Koda searching, reading, typing, greet, and celebrate with accurate 3D kinematics even when reducedMotion is true", () => {
    const step = (rig: PaintedMiraRig, t: number, reduced = false) => {
      for (let i = 0; i < 35; i++) {
        updateCompanionAnimation(rig, t, 0.04, 0, 0, 0, 0, false, reduced);
      }
      rig.root.updateMatrixWorld(true);
    };

    // 1. Searching: magnifying glass & web globe activate with scanning head
    const sBuilt = buildCompanionRig("koda", "searching", "full");
    if (sBuilt.rig.kind !== "painted_mira") throw new Error("Expected painted Koda rig");
    const sRig = sBuilt.rig;
    step(sRig, 0.0, true);
    const mag0 = new THREE.Vector3().setFromMatrixPosition(sRig.magGroup.matrixWorld);
    const headY0 = sRig.bones.Head.rotation.y;
    step(sRig, 1.4, true);
    const mag1 = new THREE.Vector3().setFromMatrixPosition(sRig.magGroup.matrixWorld);
    const headY1 = sRig.bones.Head.rotation.y;
    expect(Math.hypot(mag1.x - mag0.x, mag1.y - mag0.y, mag1.z - mag0.z)).toBeGreaterThan(0.02);
    expect(Math.abs(headY1 - headY0)).toBeGreaterThan(0.05);
    sBuilt.dispose();

    // 2. Reading: page turns & head tracks
    const rBuilt = buildCompanionRig("koda", "reading", "full");
    if (rBuilt.rig.kind !== "painted_mira") throw new Error("Expected painted Koda rig");
    const rRig = rBuilt.rig;
    step(rRig, 0.4, false);
    const preTurnPageZ = rRig.turningPagePivot.rotation.z;
    step(rRig, 2.38, false);
    expect(Math.abs(rRig.turningPagePivot.rotation.z - preTurnPageZ)).toBeGreaterThan(0.2);
    rBuilt.dispose();

    // 3. Typing: arms move dynamically over keyboard
    const tBuilt = buildCompanionRig("koda", "typing", "full");
    if (tBuilt.rig.kind !== "painted_mira") throw new Error("Expected painted Koda rig");
    const tRig = tBuilt.rig;
    step(tRig, 0.25, false);
    const handA = new THREE.Vector3().setFromMatrixPosition(tRig.bones.HandL.matrixWorld);
    step(tRig, 0.42, false);
    const handB = new THREE.Vector3().setFromMatrixPosition(tRig.bones.HandL.matrixWorld);
    expect(Math.hypot(handA.x - handB.x, handA.y - handB.y, handA.z - handB.z)).toBeGreaterThan(0.005);
    tBuilt.dispose();

    // 4. Greet & Celebrate: arm raises & body hops
    const gBuilt = buildCompanionRig("koda", "greet", "full");
    if (gBuilt.rig.kind !== "painted_mira") throw new Error("Expected painted Koda rig");
    const gRig = gBuilt.rig;
    step(gRig, 0.3, false);
    const handLWorld = new THREE.Vector3().setFromMatrixPosition(gRig.bones.HandL.matrixWorld);
    expect(handLWorld.y).toBeGreaterThan(-0.3);
    gBuilt.dispose();

    const cBuilt = buildCompanionRig("koda", "celebrate", "full");
    if (cBuilt.rig.kind !== "painted_mira") throw new Error("Expected painted Koda rig");
    const cRig = cBuilt.rig;
    step(cRig, 0.25, false);
    const cheerHandA = new THREE.Vector3().setFromMatrixPosition(cRig.bones.HandL.matrixWorld);
    expect(cRig.bones.Hips.position.y).toBeCloseTo(cRig.hipsBaseY, 4);
    expect(cRig.sparkleGroup.visible).toBe(false);
    expect(cRig.exprSmoothHappy).toBeGreaterThan(0.5);
    step(cRig, 0.65, false);
    const cheerHandB = new THREE.Vector3().setFromMatrixPosition(cRig.bones.HandL.matrixWorld);
    expect(Math.hypot(cheerHandA.x - cheerHandB.x, cheerHandA.y - cheerHandB.y, cheerHandA.z - cheerHandB.z)).toBeGreaterThan(0.01);
    cBuilt.dispose();
  });
});
