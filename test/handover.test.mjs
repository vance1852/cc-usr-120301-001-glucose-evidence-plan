import test from "node:test";
import assert from "node:assert/strict";
import { HandoverService, Role, EventType } from "../src/handover/service.mjs";
import { EventStore } from "../src/handover/store.mjs";
import { HandoverDomainError } from "../src/handover/errors.mjs";
import { buildPolicy, loadHandoverScenario, replayBranch, PERSON_WINDOW } from "../src/handover/replay.mjs";

const policy = buildPolicy(loadHandoverScenario());

function newService() {
  const store = new EventStore();
  // 基线：S1 以旧代际绑定 A 的原观察。
  store.append({
    type: EventType.DEVICE_PICKED_UP,
    payload: {
      deviceId: "S1", windowId: PERSON_WINDOW.A, personId: "A",
      appointmentId: "appt-A-baseline", bindingId: "bind-A-baseline",
      generation: "old-A-generation", at: 19,
    },
    messageId: "seed-binding-A", actorId: "A", role: Role.MEMBER, observedAt: 19, recordedAt: null,
  });
  const service = new HandoverService(store, policy);
  service.openWindow({ windowId: PERSON_WINDOW.A, personId: "A", at: 19, messageId: "w-a", ctx: { role: Role.MEMBER } });
  service.openWindow({ windowId: PERSON_WINDOW.B, personId: "B", at: 22, messageId: "w-b", ctx: { role: Role.STATION } });
  service.registerRecipient({ personId: "B", windowId: PERSON_WINDOW.B, at: 22, messageId: "reg-b", ctx: { role: Role.STATION } });
  return { service, store };
}

test("同一 messageId 重复到达只产生一份事实", () => {
  const { service, store } = newService();
  const first = service.reportCalibrationExpiry({ deviceId: "S1", at: 21, messageId: "dup-1", ctx: { role: Role.DEVICE } });
  const second = service.reportCalibrationExpiry({ deviceId: "S1", at: 21, messageId: "dup-1", ctx: { role: Role.DEVICE } });
  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.equal(second.event.eventId, first.event.eventId);
  assert.equal(store.events().filter((event) => event.type === EventType.CALIBRATION_EXPIRY_REPORTED).length, 1);
});

test("补报按设备代际路由回原窗口，拒绝拼入新持有人的新观察段", () => {
  const { service } = newService();
  service.receiveIndependentMaterial({
    materialId: "F3", sourceId: "F3", windowId: PERSON_WINDOW.A,
    at: 23, messageId: "m1", ctx: { role: Role.EXTERNAL_SOURCE },
  });
  service.signInterim({ windowId: PERSON_WINDOW.A, materialId: "F3", at: 23, messageId: "s1", ctx: { role: Role.MEMBER } });
  service.returnDevice({ deviceId: "S1", windowId: PERSON_WINDOW.A, at: 24, messageId: "r1", ctx: { role: Role.MEMBER } });
  service.confirmReadiness({ deviceId: "S1", at: 25, messageId: "q1", ctx: { role: Role.STATION } });
  service.requestPickup({ personId: "B", deviceId: "S1", at: 26, messageId: "p1", ctx: { role: Role.MEMBER } });
  service.pickupDevice({ personId: "B", deviceId: "S1", windowId: PERSON_WINDOW.B, at: 26, messageId: "p2", ctx: { role: Role.MEMBER } });

  // 旧代际补报试图串到 B 的新窗口：必须拒绝。
  assert.throws(
    () => service.uploadSupplementaryReading({
      deviceId: "S1", windowId: PERSON_WINDOW.B, generation: "old-A-generation",
      at: 29, messageId: "bad-route", ctx: { role: Role.DEVICE },
    }),
    (error) => error instanceof HandoverDomainError && error.code === "UNPROCESSABLE",
  );
  // 正确路由回 A 的原窗口：只进补充台账。
  const ok = service.uploadSupplementaryReading({
    deviceId: "S1", windowId: PERSON_WINDOW.A, generation: "old-A-generation",
    at: 29, messageId: "good-route", ctx: { role: Role.DEVICE },
  });
  assert.equal(ok.duplicate, false);
  assert.equal(service.evidenceGap(PERSON_WINDOW.B).supplementary.length, 0);
  assert.equal(service.evidenceGap(PERSON_WINDOW.A).supplementary.length, 1);
});

test("未完成实物交回与质控认可不能重绑发放", () => {
  const { service } = newService();
  assert.throws(
    () => service.pickupDevice({ personId: "B", deviceId: "S1", windowId: PERSON_WINDOW.B, at: 26, messageId: "x1", ctx: { role: Role.MEMBER } }),
    (error) => error instanceof HandoverDomainError && error.code === "UNPROCESSABLE",
  );
});

test("重绑三步是独立事实：交回、质控、新观察确认不能互相替代", () => {
  const { service } = newService();
  service.receiveIndependentMaterial({
    materialId: "F3", sourceId: "F3", windowId: PERSON_WINDOW.A,
    at: 23, messageId: "m1", ctx: { role: Role.EXTERNAL_SOURCE },
  });
  service.signInterim({ windowId: PERSON_WINDOW.A, materialId: "F3", at: 23, messageId: "s1", ctx: { role: Role.MEMBER } });
  // 交回后直接发放，跳过质控：拒绝。
  service.returnDevice({ deviceId: "S1", windowId: PERSON_WINDOW.A, at: 24, messageId: "r1", ctx: { role: Role.MEMBER } });
  assert.throws(
    () => service.pickupDevice({ personId: "B", deviceId: "S1", windowId: PERSON_WINDOW.B, at: 24, messageId: "x2", ctx: { role: Role.MEMBER } }),
    (error) => error instanceof HandoverDomainError,
  );
  service.confirmReadiness({ deviceId: "S1", at: 25, messageId: "q1", ctx: { role: Role.STATION } });
  service.pickupDevice({ personId: "B", deviceId: "S1", windowId: PERSON_WINDOW.B, at: 26, messageId: "p2", ctx: { role: Role.MEMBER } });
  const lifecycle = service.deviceLifecycle("S1");
  const steps = new Set(lifecycle.steps.map((step) => step.step));
  assert.deepEqual([...steps].sort(), ["actual-rebinding", "new-observation-confirmation", "quality-control-acceptance"].sort());
});

test("保留观察路径下完整读数交付前不能实物交回", () => {
  const { service } = newService();
  service.signLongerObservation({ windowId: PERSON_WINDOW.A, at: 23, messageId: "lo1", ctx: { role: Role.MEMBER } });
  assert.throws(
    () => service.returnDevice({ deviceId: "S1", windowId: PERSON_WINDOW.A, at: 24, messageId: "early", ctx: { role: Role.MEMBER } }),
    (error) => error instanceof HandoverDomainError && error.code === "UNPROCESSABLE",
  );
  service.receiveFullReadout({
    deviceId: "S1", windowId: PERSON_WINDOW.A, at: 27,
    messageId: "full", ctx: { role: Role.DEVICE },
  });
  // 最早第 28 刻才能实物交回。
  assert.throws(
    () => service.returnDevice({ deviceId: "S1", windowId: PERSON_WINDOW.A, at: 27, messageId: "early2", ctx: { role: Role.MEMBER } }),
    (error) => error instanceof HandoverDomainError,
  );
  const returned = service.returnDevice({ deviceId: "S1", windowId: PERSON_WINDOW.A, at: 28, messageId: "ok-return", ctx: { role: Role.MEMBER } });
  assert.equal(returned.event.type, EventType.DEVICE_RETURNED);
});

test("人工复核必须显式选择路径并附第二位用户预约影响说明", () => {
  const { service } = newService();
  service.submitLoanApplication({
    applicationId: "app-1", deviceId: "S1", applicantWindowId: PERSON_WINDOW.A,
    at: 23, messageId: "loan", ctx: { role: Role.STATION },
  });
  assert.throws(
    () => service.recordManualReview({ applicationId: "app-1", at: 24, option: "unknown", reviewerId: "desk", impactStatement: "x", ctx: { role: Role.STATION } }),
    (error) => error instanceof HandoverDomainError && error.code === "VALIDATION",
  );
  assert.throws(
    () => service.recordManualReview({ applicationId: "app-1", at: 24, option: "retention", reviewerId: "desk", impactStatement: "  ", ctx: { role: Role.STATION } }),
    (error) => error instanceof HandoverDomainError && error.code === "VALIDATION",
  );
});

test("改约只新增记录，原预约区间不被改写；窗口后须凭新约签收", () => {
  const { service } = newService();
  service.signReschedule({ personId: "B", windowId: PERSON_WINDOW.B, range: [30, 31], at: 24, messageId: "rs1", ctx: { role: Role.STATION } });
  const appointments = service.listAppointments("B");
  const original = appointments.find((item) => item.type === "original");
  const rescheduled = appointments.find((item) => item.type === "rescheduled");
  assert.deepEqual(original.range, [22, 27]);
  assert.equal(original.status, "consented-reschedule");
  assert.deepEqual(rescheduled.range, [30, 31]);
  // 原窗口内不能再凭已改约的原约领取。
  const request = service.requestPickup({ personId: "B", deviceId: "S1", at: 26, messageId: "req", ctx: { role: Role.MEMBER } });
  assert.equal(request.event.payload.eligible, false);
});

test("独立来源资料只作暂存，不自动补齐设备读数缺口", () => {
  const { service } = newService();
  service.receiveIndependentMaterial({
    materialId: "F3", sourceId: "F3", windowId: PERSON_WINDOW.A,
    at: 23, messageId: "m1", ctx: { role: Role.EXTERNAL_SOURCE },
  });
  service.signInterim({ windowId: PERSON_WINDOW.A, materialId: "F3", at: 23, messageId: "s1", ctx: { role: Role.MEMBER } });
  service.returnDevice({ deviceId: "S1", windowId: PERSON_WINDOW.A, at: 24, messageId: "r1", ctx: { role: Role.MEMBER } });
  const gap = service.evidenceGap(PERSON_WINDOW.A);
  assert.equal(gap.items.find((item) => item.item === "continuous-device-readings").status, "gap");
  assert.equal(gap.items.find((item) => item.item === "complete-readout").status, "missing");
  assert.equal(gap.independentMaterials[0].status, "stashed");
});

test("回放两个分支的结论与 fixture 期望一致", () => {
  const scenario = loadHandoverScenario();
  const branch0 = replayBranch(scenario, 0);
  const branch1 = replayBranch(scenario, 1);
  assert.equal(branch0.decision, "early-return");
  assert.equal(branch1.decision, "retention");
  // 分支一：B 当窗实领；分支二：B 凭新约实领。
  assert.equal(branch0.summary.appointmentsB.find((item) => item.type === "original").fulfilledAt, 26);
  assert.equal(branch1.summary.appointmentsB.find((item) => item.type === "rescheduled").fulfilledAt, 30);
  // 两个分支的补报都只落在 A 的台账。
  assert.equal(branch0.summary.gapA.supplementary.length, 1);
  assert.equal(branch1.summary.gapB.supplementary.length, 0);
});
