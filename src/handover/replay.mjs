// 把 handover-scenario.json 的合成事件回放为真实办理过程。
// 每个分支从共同前序独立重建一个服务实例；observed 与 commonFollowup 按
// （合成时刻、同刻次序）合并。替用申请与人工复核是本服务显式增加的办理事实，
// 不改动 fixture 本身。
import fs from "node:fs";
import { HandoverService, Role } from "./service.mjs";
import { EventStore } from "./store.mjs";

const DEFAULT_SCENARIO_PATH = new URL("../../handover-scenario.json", import.meta.url);

export function loadHandoverScenario(path = DEFAULT_SCENARIO_PATH) {
  return JSON.parse(fs.readFileSync(path, "utf8"));
}

export function buildPolicy(scenario) {
  return {
    device: { id: scenario.contract.device, spareCount: scenario.contract.spareCount },
    windows: {
      "W-A": { range: scenario.contract.A.window, acceptsPartial: scenario.contract.A.acceptsPartial },
      "W-B": { range: scenario.contract.B.window, requiresPhysicalReceipt: scenario.contract.B.requiresPhysicalReceipt },
    },
    existingPickupB: scenario.sharedOperationalFacts.existingPickupB,
    sharedFacts: {
      earliestCompleteEvidence: scenario.sharedOperationalFacts.A.earliestCompleteEvidence,
      earliestPhysicalReturnIfComplete: scenario.sharedOperationalFacts.A.earliestPhysicalReturnIfComplete,
      reuseRequires: scenario.sharedOperationalFacts.reuseRequires,
      cleaningMinMinutes: scenario.sharedOperationalFacts.cleaningMinMinutes,
    },
  };
}

export const PERSON_WINDOW = Object.freeze({ A: "W-A", B: "W-B" });
export const MATERIAL_ID = "F3";
export const APPLICATION_ID = "loan-S1-recall";

// 同刻事件的先后次序：前置事实 → 申请/复核 → 实际执行 → 查询/补报。
const SUB_ORDER = Object.freeze({
  "entered-observation": 10,
  "calibration-expiry-reported": 20,
  "new-recipient-arrived": 30,
  "independent-observation-available": 42,
  "independent-measurement-arrived": 40,
  "loan-application": 45,
  "interim-material-signed": 50,
  "longer-observation-signed": 50,
  "manual-review": 55,
  "valid-complete-readout-received": 65,
  "modified-appointment-signed": 60,
  "actual-return": 70,
  "readiness-confirmed": 80,
  "original-pickup-request": 84,
  "last-original-window-pickup-request": 84,
  "later-pickup-request": 84,
  "physical-pickup": 90,
  "original-observation-query": 92,
  "new-observation-review-request": 95,
  "old-reading-upload": 96,
});

const roleFor = (kind, subject) => {
  if (kind === "old-reading-upload" || kind === "valid-complete-readout-received") {
    return Role.DEVICE;
  }
  if (kind === "actual-return") return Role.MEMBER;
  if (kind === "readiness-confirmed" || kind === "loan-application" || kind === "manual-review"
    || kind === "independent-observation-available") {
    return Role.STATION;
  }
  if (kind === "physical-pickup" || kind === "original-pickup-request"
    || kind === "last-original-window-pickup-request" || kind === "later-pickup-request") {
    return Role.MEMBER;
  }
  if (subject === "desk" || subject === "station") return Role.STATION;
  if (subject === "F3") return Role.EXTERNAL_SOURCE;
  if (subject === "S1") return Role.DEVICE;
  return Role.MEMBER;
};

const messageId = (branchIndex, tick, kind, subject) =>
  `br${branchIndex}-t${tick}-${kind}-${subject}`.replaceAll(" ", "-");

// fixture 约定：设备来件以设备为 subject；实物交回/领取以人员为 subject、设备为 object；
// 质控认可以服务站为 subject、设备为 object。
const PERSON_SUBJECT_KINDS = new Set([
  "actual-return", "physical-pickup", "original-pickup-request",
  "last-original-window-pickup-request", "later-pickup-request",
]);
// 人员为 subject、设备为 object 的事件（actual-return/physical-pickup/领取请求/完整读数交付），
// 以及服务站为 subject、设备为 object 的质控认可，都需要从 object 取设备。
const OBJECT_IS_DEVICE_KINDS = new Set([
  ...PERSON_SUBJECT_KINDS,
  "readiness-confirmed",
  "valid-complete-readout-received",
]);
const deviceOf = (kind, subject, object) =>
  (OBJECT_IS_DEVICE_KINDS.has(kind) ? object : subject);

const personOf = (kind, subject, object) => (PERSON_SUBJECT_KINDS.has(kind) ? subject : object);

// 回收开始时 S1 已实际绑定在 A 的原观察段（旧代际），用同一事件类型建立基线。
function appendBaselineBinding(store) {
  store.append({
    type: "device-picked-up",
    payload: {
      deviceId: "S1",
      windowId: PERSON_WINDOW.A,
      personId: "A",
      appointmentId: "appt-A-baseline",
      bindingId: "bind-A-baseline",
      generation: "old-A-generation",
      at: 19,
    },
    messageId: "seed-binding-A",
    actorId: "A",
    role: Role.MEMBER,
    observedAt: 19,
    recordedAt: null,
  });
}

// 把一条 fixture 事件翻译成对服务的办理动作。
function toCommands(item, service, branchIndex) {
  const [at, kind, subject, object, credential] = item;
  const ctx = { actorId: subject === "desk" ? "desk" : subject, role: roleFor(kind, subject), observedAt: at };
  const id = messageId(branchIndex, at, kind, subject);

  switch (kind) {
    case "entered-observation":
      return [() => service.openWindow({ windowId: PERSON_WINDOW[object], personId: object, at, messageId: id, ctx })];
    case "calibration-expiry-reported":
      return [() => service.reportCalibrationExpiry({ deviceId: subject, at, messageId: id, ctx })];
    case "new-recipient-arrived":
      return [() => service.registerRecipient({ personId: object, windowId: PERSON_WINDOW.B, at, messageId: id, ctx })];
    case "independent-measurement-arrived":
      return [
        () => service.receiveIndependentMaterial({
          materialId: subject,
          sourceId: subject,
          windowId: PERSON_WINDOW.A,
          at,
          messageId: id,
          ctx,
        }),
      ];
    case "interim-material-signed":
      return [() => service.signInterim({ windowId: PERSON_WINDOW.A, materialId: MATERIAL_ID, at, messageId: id, ctx })];
    case "longer-observation-signed":
      return [() => service.signLongerObservation({ windowId: PERSON_WINDOW.A, at, messageId: id, ctx })];
    case "modified-appointment-signed":
      return [
        () => service.signReschedule({
          personId: "B",
          windowId: PERSON_WINDOW.B,
          range: credential,
          at,
          messageId: id,
          ctx,
        }),
      ];
    case "actual-return":
      return [() => service.returnDevice({ deviceId: deviceOf(kind, subject, object), windowId: PERSON_WINDOW[subject], at, messageId: id, ctx })];
    case "readiness-confirmed":
      return [() => service.confirmReadiness({ deviceId: object, at, messageId: id, ctx })];
    case "physical-pickup":
      return [
        () => service.requestPickup({ personId: personOf(kind, subject, object), deviceId: deviceOf(kind, subject, object), at, messageId: `${id}-request`, ctx }),
        () => service.pickupDevice({
          personId: personOf(kind, subject, object),
          deviceId: deviceOf(kind, subject, object),
          windowId: PERSON_WINDOW[object],
          at,
          messageId: id,
          ctx,
        }),
      ];
    case "valid-complete-readout-received":
      // 元组形态：[时刻, valid-complete-readout-received, 人员, 设备]
      return [
        () => service.receiveFullReadout({
          deviceId: object,
          windowId: PERSON_WINDOW[subject],
          at,
          messageId: id,
          payload: { synthetic: true },
          ctx,
        }),
      ];
    case "new-observation-review-request":
      return [
        () => service.requestNewObservationReview({
          windowId: PERSON_WINDOW[subject],
          materialId: object,
          at,
          messageId: id,
          ctx,
        }),
      ];
    case "independent-observation-available":
      return [() => service.notifyIndependentObservation({ materialId: object, at, messageId: id, ctx })];
    case "original-pickup-request":
    case "last-original-window-pickup-request":
    case "later-pickup-request":
      return [() => service.requestPickup({ personId: personOf(kind, subject, object), deviceId: deviceOf(kind, subject, object), at, messageId: id, ctx })];
    case "original-observation-query":
      return [() => service.logEvidenceQuery({ windowId: PERSON_WINDOW[subject], at, messageId: id, ctx })];
    case "old-reading-upload": {
      // 元组形态：[时刻, old-reading-upload, 设备, 人员, 代际凭据]
      const [, , uploadDevice, uploadPerson, generation] = item;
      return [
        () => service.uploadSupplementaryReading({
          deviceId: uploadDevice,
          windowId: PERSON_WINDOW[uploadPerson],
          generation,
          at,
          messageId: id,
          payload: { synthetic: true, source: "post-hoc" },
          ctx,
        }),
      ];
    }
    default:
      return [];
  }
}

const branchDecision = (observed) =>
  (observed.some(([, kind]) => kind === "interim-material-signed")
    ? "early-return"
    : "retention");

// 单分支回放：共同前序 → 分支特有确认 → 共同事后办理，全部按合成时钟排序。
// fixture 的 before 使用对象形态，observed/commonFollowup 使用数组元组，先归一化为元组。
const normalize = (item) =>
  (Array.isArray(item)
    ? item
    : [item.at, item.kind, item.subject, item.object, ...(item.credential ? [item.credential] : [])]);

export function replayBranch(scenario, branchIndex, { policy = buildPolicy(scenario) } = {}) {
  const branch = scenario.branches[branchIndex];
  const decision = branchDecision(branch.observed);
  const store = new EventStore();
  appendBaselineBinding(store);
  const service = new HandoverService(store, policy);

  const timeline = [
    ...scenario.before.map((item) => ({ raw: normalize(item), origin: "before" })),
    ...branch.observed.map((item) => ({ raw: normalize(item), origin: "observed" })),
    ...scenario.commonFollowup.map((item) => ({ raw: normalize(item), origin: "followup" })),
  ].map((entry) => {
    const [at, kind] = entry.raw;
    return { ...entry, at, kind, sub: SUB_ORDER[kind] ?? 5 };
  });

  // 替用申请（设备/服务站实际来件）与人工复核是显式办理事实，
  // 插在独立资料到达之后、分支签署/交回之前。
  timeline.push({ raw: [23, "loan-application", "station", "S1"], origin: "derived", at: 23, kind: "loan-application", sub: SUB_ORDER["loan-application"] });
  timeline.push({ raw: [24, "manual-review", "desk", "S1", decision], origin: "derived", at: 24, kind: "manual-review", sub: SUB_ORDER["manual-review"] });
  timeline.sort((a, b) => (a.at - b.at) || (a.sub - b.sub));

  const trace = [];
  for (const entry of timeline) {
    if (entry.kind === "loan-application") {
      const result = service.submitLoanApplication({
        applicationId: APPLICATION_ID,
        deviceId: "S1",
        applicantWindowId: PERSON_WINDOW.A,
        at: entry.at,
        messageId: `br${branchIndex}-loan-application`,
        ctx: { actorId: "station", role: Role.STATION, observedAt: entry.at },
      });
      trace.push({ ...entry, eventType: result.event.type, eventId: result.event.eventId });
      continue;
    }
    if (entry.kind === "manual-review") {
      const application = service.getApplication(APPLICATION_ID);
      const result = service.recordManualReview({
        applicationId: APPLICATION_ID,
        at: entry.at,
        option: decision,
        reviewerId: "desk",
        impactStatement: application.impact.options[decision].statement,
        messageId: `br${branchIndex}-manual-review`,
        ctx: { actorId: "desk", role: Role.STATION, observedAt: entry.at },
      });
      trace.push({ ...entry, eventType: result.event.type, eventId: result.event.eventId });
      continue;
    }
    const outputs = toCommands(entry.raw, service, branchIndex).map((command) => command());
    trace.push({
      ...entry,
      eventType: outputs[0]?.event?.type ?? "noop",
      eventId: outputs[0]?.event?.eventId ?? null,
      duplicates: outputs.filter((output) => output?.duplicate).length,
    });
  }

  return { branchIndex, decision, service, store, trace, summary: summarize(service) };
}

function summarize(service) {
  return {
    application: service.getApplication(APPLICATION_ID),
    reviews: service.getState().reviews,
    windowA: service.handoverBasis(PERSON_WINDOW.A),
    windowB: service.handoverBasis(PERSON_WINDOW.B),
    physicianQueue: service.physicianReviewQueue(),
    device: service.deviceLifecycle("S1"),
    pickupRequestsB: service.listPickupRequests("B"),
    appointmentsB: service.listAppointments("B"),
    gapA: service.evidenceGap(PERSON_WINDOW.A),
    gapB: service.evidenceGap(PERSON_WINDOW.B),
  };
}
