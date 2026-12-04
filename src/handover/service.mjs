// 居家健康项目：监测设备回收与观察交接的领域服务。
// 职责边界：只办理设备领还、观察资料接收与医生复核所需的证据台账，
// 不制定医学阈值，不输出诊断或治疗建议。读数载荷以合成值原样留存，不做解读。
import { ErrorCode, fail } from "./errors.mjs";

export const EventType = Object.freeze({
  WINDOW_OPENED: "window-opened",
  CALIBRATION_EXPIRY_REPORTED: "calibration-expiry-reported",
  RECIPIENT_REGISTERED: "recipient-registered",
  INDEPENDENT_MATERIAL_RECEIVED: "independent-material-received",
  INDEPENDENT_OBSERVATION_NOTIFIED: "independent-observation-notified",
  LOAN_APPLICATION_SUBMITTED: "loan-application-submitted",
  MANUAL_REVIEW_RECORDED: "manual-review-recorded",
  INTERIM_MATERIAL_SIGNED: "interim-material-signed",
  LONGER_OBSERVATION_SIGNED: "longer-observation-signed",
  RESCHEDULE_SIGNED: "reschedule-signed",
  DEVICE_RETURNED: "device-returned",
  READINESS_CONFIRMED: "readiness-confirmed",
  PICKUP_REQUESTED: "pickup-requested",
  DEVICE_PICKED_UP: "device-picked-up",
  FULL_READOUT_RECEIVED: "full-readout-received",
  REVIEW_REQUESTED: "new-observation-review-requested",
  SUPPLEMENTARY_READING_UPLOADED: "supplementary-reading-uploaded",
  EVIDENCE_QUERIED: "evidence-queried",
});

export const Role = Object.freeze({
  DEVICE: "device",
  STATION: "station",
  MEMBER: "member",
  PHYSICIAN: "physician",
  EXTERNAL_SOURCE: "external-source",
});

const ROLE_RULES = Object.freeze({
  [EventType.LOAN_APPLICATION_SUBMITTED]: [Role.STATION],
  [EventType.MANUAL_REVIEW_RECORDED]: [Role.STATION],
  [EventType.READINESS_CONFIRMED]: [Role.STATION],
  [EventType.DEVICE_RETURNED]: [Role.DEVICE, Role.MEMBER],
  [EventType.FULL_READOUT_RECEIVED]: [Role.DEVICE],
  [EventType.SUPPLEMENTARY_READING_UPLOADED]: [Role.DEVICE],
  [EventType.CALIBRATION_EXPIRY_REPORTED]: [Role.DEVICE, Role.STATION],
  [EventType.DEVICE_PICKED_UP]: [Role.MEMBER, Role.STATION],
  [EventType.RESCHEDULE_SIGNED]: [Role.MEMBER, Role.STATION],
});

const requireRole = (eventType, role) => {
  const allowed = ROLE_RULES[eventType];
  if (allowed && !allowed.includes(role)) {
    fail(ErrorCode.UNAUTHORIZED, `角色 ${role} 不能办理 ${eventType}，允许角色：${allowed.join("、")}`);
  }
};

const emptyLedger = () => ({ materialIds: [], reviewRequests: [], supplementary: [], queries: [], fullReadoutAt: null });

export class HandoverService {
  #store;
  #policy;
  #state;

  constructor(store, policy) {
    this.#store = store;
    this.#policy = policy;
    this.#state = this.#fold(store.events());
  }

  get events() {
    return this.#store.events();
  }

  // ---- 通用入库：角色校验、messageId 去重、单事件折叠 ----
  #record(type, payload, ctx = {}) {
    const { messageId = null, actorId = "system", role = Role.STATION, observedAt = null } = ctx;
    const duplicate = messageId ? this.#store.eventByMessage(messageId) : null;
    if (duplicate) return { duplicate: true, event: duplicate };
    requireRole(type, role);
    const envelope = {
      type,
      payload,
      messageId,
      actorId,
      role,
      observedAt,
      recordedAt: this.#policy.clockTick ?? null,
    };
    const { event } = this.#store.append(envelope);
    this.#apply(event);
    return { duplicate: false, event };
  }

  #fold(events) {
    const state = {
      devices: new Map(),
      windows: new Map(),
      persons: new Map(),
      appointments: new Map(),
      applications: new Map(),
      materials: new Map(),
      reviews: [],
      pickupRequests: [],
      ledger: new Map(),
    };
    for (const event of events) this.#apply(event, state);
    return state;
  }
  #apply(event, providedState) {
    const state = providedState ?? this.#state;
    const { type, payload, eventId, recordedAt } = event;
    const ledgerOf = (windowId) => {
      if (!state.ledger.has(windowId)) state.ledger.set(windowId, emptyLedger());
      return state.ledger.get(windowId);
    };
    const ensureDevice = (deviceId) => {
      if (!state.devices.has(deviceId)) {
        state.devices.set(deviceId, {
          id: deviceId,
          status: "deployed",
          calibrationExpiredAt: null,
          returnedAt: null,
          qualifiedAt: null,
          holderId: null,
          currentBindingId: null,
          bindings: [],
        });
      }
      return state.devices.get(deviceId);
    };
    const ensurePerson = (personId) => {
      if (!state.persons.has(personId)) state.persons.set(personId, { id: personId, windowIds: [] });
      return state.persons.get(personId);
    };

    switch (type) {
      case EventType.WINDOW_OPENED: {
        const { windowId, personId, at } = payload;
        const person = ensurePerson(personId);
        if (!person.windowIds.includes(windowId)) person.windowIds.push(windowId);
        state.windows.set(windowId, {
          id: windowId,
          personId,
          enteredAt: at,
          range: this.#policy.windows[windowId]?.range ?? null,
          acceptsPartial: this.#policy.windows[windowId]?.acceptsPartial ?? false,
          requiresPhysicalReceipt: this.#policy.windows[windowId]?.requiresPhysicalReceipt ?? false,
          signedMode: null,
          signedAt: null,
        });
        ledgerOf(windowId);
        break;
      }
      case EventType.CALIBRATION_EXPIRY_REPORTED: {
        const device = ensureDevice(payload.deviceId);
        device.calibrationExpiredAt = payload.at;
        break;
      }
      case EventType.RECIPIENT_REGISTERED: {
        const { personId, windowId, at } = payload;
        const person = ensurePerson(personId);
        if (!person.windowIds.includes(windowId)) person.windowIds.push(windowId);
        if (!state.windows.has(windowId)) {
          state.windows.set(windowId, {
            id: windowId,
            personId,
            enteredAt: at,
            range: this.#policy.windows[windowId]?.range ?? null,
            acceptsPartial: this.#policy.windows[windowId]?.acceptsPartial ?? false,
            requiresPhysicalReceipt: this.#policy.windows[windowId]?.requiresPhysicalReceipt ?? false,
            signedMode: null,
            signedAt: null,
          });
        }
        const apptId = `appt-${personId}-original`;
        if (!state.appointments.has(apptId)) {
          const range = this.#policy.windows[windowId]?.range ?? [null, null];
          state.appointments.set(apptId, {
            id: apptId,
            personId,
            windowId,
            type: "original",
            range,
            status: "open",
            sourceAppointmentId: null,
            consentAt: null,
            fulfilledAt: null,
            createdAt: at,
          });
        }
        ledgerOf(windowId);
        break;
      }
      case EventType.INDEPENDENT_MATERIAL_RECEIVED: {
        const { materialId, sourceId, windowId, at } = payload;
        state.materials.set(materialId, {
          id: materialId,
          sourceId,
          windowId,
          receivedAt: at,
          status: "stashed",
          notifiedAt: null,
          followUpRequestedAt: null,
          physicianNote: null,
        });
        const ledger = ledgerOf(windowId);
        if (!ledger.materialIds.includes(materialId)) ledger.materialIds.push(materialId);
        break;
      }
      case EventType.INDEPENDENT_OBSERVATION_NOTIFIED: {
        const material = state.materials.get(payload.materialId);
        if (material) material.notifiedAt = payload.at;
        break;
      }
      case EventType.LOAN_APPLICATION_SUBMITTED: {
        state.applications.set(payload.applicationId, {
          id: payload.applicationId,
          deviceId: payload.deviceId,
          applicantWindowId: payload.applicantWindowId,
          submittedAt: payload.at,
          impact: payload.impact,
          decision: null,
        });
        break;
      }
      case EventType.MANUAL_REVIEW_RECORDED: {
        const application = state.applications.get(payload.applicationId);
        if (application) {
          application.decision = {
            recordId: payload.recordId,
            at: payload.at,
            reviewerId: payload.reviewerId,
            option: payload.option,
            impactStatement: payload.impactStatement,
          };
        }
        state.reviews.push({ ...payload, eventId });
        break;
      }
      case EventType.INTERIM_MATERIAL_SIGNED: {
        const window = state.windows.get(payload.windowId);
        if (window) {
          window.signedMode = "interim";
          window.signedAt = payload.at;
          window.interimMaterialId = payload.materialId;
        }
        break;
      }
      case EventType.LONGER_OBSERVATION_SIGNED: {
        const window = state.windows.get(payload.windowId);
        if (window) {
          window.signedMode = "retention";
          window.signedAt = payload.at;
        }
        break;
      }
      case EventType.RESCHEDULE_SIGNED: {
        const original = state.appointments.get(payload.sourceAppointmentId);
        if (original) original.status = "consented-reschedule";
        state.appointments.set(payload.appointmentId, {
          id: payload.appointmentId,
          personId: payload.personId,
          windowId: payload.windowId,
          type: "rescheduled",
          range: payload.range,
          status: "open",
          sourceAppointmentId: payload.sourceAppointmentId,
          consentAt: payload.at,
          fulfilledAt: null,
          createdAt: payload.at,
        });
        break;
      }
      case EventType.DEVICE_RETURNED: {
        const device = ensureDevice(payload.deviceId);
        const binding = device.bindings.find((item) => item.id === payload.bindingId);
        if (binding) {
          binding.returnedAt = payload.at;
          binding.readoutCompleteAt = ledgerOf(binding.windowId).fullReadoutAt;
        }
        device.status = "returned";
        device.returnedAt = payload.at;
        device.currentBindingId = null;
        device.holderId = null;
        break;
      }
      case EventType.READINESS_CONFIRMED: {
        const device = ensureDevice(payload.deviceId);
        device.status = "qualified";
        device.qualifiedAt = payload.at;
        break;
      }
      case EventType.PICKUP_REQUESTED: {
        state.pickupRequests.push({ ...payload, eventId });
        break;
      }
      case EventType.DEVICE_PICKED_UP: {
        const device = ensureDevice(payload.deviceId);
        device.bindings.push({
          id: payload.bindingId,
          windowId: payload.windowId,
          personId: payload.personId,
          generation: payload.generation,
          boundAt: payload.at,
          returnedAt: null,
          readoutCompleteAt: null,
        });
        device.status = "deployed";
        device.holderId = payload.personId;
        device.currentBindingId = payload.bindingId;
        const appointment = state.appointments.get(payload.appointmentId);
        if (appointment) appointment.fulfilledAt = payload.at;
        ledgerOf(payload.windowId);
        break;
      }
      case EventType.FULL_READOUT_RECEIVED: {
        const device = ensureDevice(payload.deviceId);
        const binding = device.bindings.find((item) => item.id === device.currentBindingId);
        if (binding) binding.readoutCompleteAt = payload.at;
        ledgerOf(payload.windowId).fullReadoutAt = payload.at;
        break;
      }
      case EventType.REVIEW_REQUESTED: {
        const ledger = ledgerOf(payload.windowId);
        ledger.reviewRequests.push({ materialId: payload.materialId, at: payload.at, eventId });
        const material = state.materials.get(payload.materialId);
        if (material) material.followUpRequestedAt = payload.at;
        break;
      }
      case EventType.SUPPLEMENTARY_READING_UPLOADED: {
        // 关键不变量：补报按设备代际路由回原窗口，只进补充台账，
        // 不回写绑定、不改变覆盖缺口、不进入当前持有人的新窗口。
        ledgerOf(payload.windowId).supplementary.push({ ...payload, eventId, recordedAt });
        break;
      }
      case EventType.EVIDENCE_QUERIED: {
        ledgerOf(payload.windowId).queries.push({ at: payload.at, actorId: event.actorId, eventId });
        break;
      }
      default:
        break;
    }
    return state;
  }

  #requireWindow(windowId) {
    return this.#state.windows.get(windowId) ?? fail(ErrorCode.NOT_FOUND, `观察窗口不存在：${windowId}`);
  }

  #requireDevice(deviceId) {
    return this.#state.devices.get(deviceId) ?? fail(ErrorCode.NOT_FOUND, `设备不存在：${deviceId}`);
  }

  #activeBinding(device) {
    return device.bindings.find((item) => item.id === device.currentBindingId) ?? null;
  }

  // ================= 接入命令 =================

  openWindow({ windowId, personId, at, messageId, ctx }) {
    return this.#record(EventType.WINDOW_OPENED, { windowId, personId, at }, { ...ctx, messageId });
  }

  reportCalibrationExpiry({ deviceId, at, messageId, ctx }) {
    return this.#record(EventType.CALIBRATION_EXPIRY_REPORTED, { deviceId, at }, { ...ctx, messageId });
  }

  registerRecipient({ personId, windowId, at, messageId, ctx }) {
    return this.#record(EventType.RECIPIENT_REGISTERED, { personId, windowId, at }, { ...ctx, messageId });
  }

  receiveIndependentMaterial({ materialId, sourceId, windowId, at, messageId, ctx }) {
    this.#requireWindow(windowId);
    return this.#record(
      EventType.INDEPENDENT_MATERIAL_RECEIVED,
      { materialId, sourceId, windowId, at },
      { ...ctx, messageId },
    );
  }

  notifyIndependentObservation({ materialId, at, messageId, ctx }) {
    const material = this.#state.materials.get(materialId);
    if (!material) fail(ErrorCode.NOT_FOUND, `独立资料不存在：${materialId}`);
    return this.#record(
      EventType.INDEPENDENT_OBSERVATION_NOTIFIED,
      { materialId, at },
      { ...ctx, messageId },
    );
  }

  // 设备端/服务站提交替用申请：随申请给出两种办理路径对第二位用户预约的影响说明。
  submitLoanApplication({ applicationId, deviceId, applicantWindowId, at, messageId, ctx }) {
    if (this.#state.applications.has(applicationId)) {
      return { duplicate: true, event: this.#store.eventByMessage(messageId) };
    }
    this.#requireDevice(deviceId);
    const impact = this.#buildImpact(at);
    return this.#record(
      EventType.LOAN_APPLICATION_SUBMITTED,
      { applicationId, deviceId, applicantWindowId, at, impact },
      { ...ctx, messageId },
    );
  }

  #buildImpact(at) {
    const lastPickup = this.#policy.existingPickupB.inclusiveLastPickup;
    const alternative = this.#policy.existingPickupB.availableAlternative;
    return {
      noSpare: this.#policy.device.spareCount === 0,
      explainedAt: at,
      options: {
        "early-return": {
          id: "early-return",
          label: "原用户先交回设备，独立资料暂存",
          secondUserMissesExistingAppointment: false,
          statement: `第二位用户可在原预约窗口（最晚第 ${lastPickup} 刻，含）实际领取；第一位用户交回后失去本轮连续设备读数，独立来源资料仅作医生暂存。`,
          basis: ["设备实物交回", "清洁质控认可", "新申请人当窗签收"],
        },
        retention: {
          id: "retention",
          label: "原用户保留设备至原观察可交付",
          secondUserMissesExistingAppointment: true,
          statement: `第一位用户保留设备以补够原观察；设备无法在第 ${lastPickup} 刻前完成交回与质控，第二位用户错过现有预约，须另行签署第 ${alternative[0]}-${alternative[1]} 刻的新约后再实际领取。`,
          basis: ["完整读数交付后再交回", "原预约不改写，只新增改约记录"],
        },
      },
    };
  }

  // 服务站人工复核：必须显式选择路径并复述对第二位用户的影响。
  recordManualReview({ applicationId, at, option, reviewerId, impactStatement, messageId, ctx }) {
    const application = this.#state.applications.get(applicationId);
    if (!application) fail(ErrorCode.NOT_FOUND, `替用申请不存在：${applicationId}`);
    if (application.decision) fail(ErrorCode.CONFLICT, `申请已有复核结论：${applicationId}`);
    if (!["early-return", "retention"].includes(option)) {
      fail(ErrorCode.VALIDATION, "复核选项必须是 early-return 或 retention");
    }
    if (typeof impactStatement !== "string" || impactStatement.trim() === "") {
      fail(ErrorCode.VALIDATION, "人工复核必须附上对第二位用户预约影响的说明");
    }
    const recordId = `rev-${String(this.#state.reviews.length + 1).padStart(4, "0")}`;
    return this.#record(
      EventType.MANUAL_REVIEW_RECORDED,
      { applicationId, recordId, at, option, reviewerId, impactStatement },
      { ...ctx, messageId },
    );
  }

  signInterim({ windowId, materialId, at, messageId, ctx }) {
    const window = this.#requireWindow(windowId);
    if (!window.acceptsPartial) fail(ErrorCode.UNPROCESSABLE, `窗口 ${windowId} 不接受部分资料暂存`);
    if (!this.#state.materials.has(materialId)) fail(ErrorCode.NOT_FOUND, `独立资料不存在：${materialId}`);
    return this.#record(
      EventType.INTERIM_MATERIAL_SIGNED,
      { windowId, materialId, at },
      { ...ctx, messageId },
    );
  }

  signLongerObservation({ windowId, at, messageId, ctx }) {
    this.#requireWindow(windowId);
    return this.#record(
      EventType.LONGER_OBSERVATION_SIGNED,
      { windowId, at },
      { ...ctx, messageId },
    );
  }

  signReschedule({ personId, windowId, range, at, messageId, ctx }) {
    this.#requireWindow(windowId);
    if (!Array.isArray(range) || range.length !== 2) fail(ErrorCode.VALIDATION, "改约区间必须是两个时刻");
    const sourceAppointmentId = `appt-${personId}-original`;
    const original = this.#state.appointments.get(sourceAppointmentId);
    if (!original) fail(ErrorCode.UNPROCESSABLE, "缺少原预约，无法在其基础上签署改约");
    if (original.range[1] >= range[0]) {
      fail(ErrorCode.VALIDATION, "新约必须在原窗口之后，原预约保持不变");
    }
    const appointmentId = `appt-${personId}-rescheduled`;
    if (this.#state.appointments.has(appointmentId)) fail(ErrorCode.CONFLICT, "改约记录已存在，不能重复签署");
    return this.#record(
      EventType.RESCHEDULE_SIGNED,
      { appointmentId, sourceAppointmentId, personId, windowId, range, at },
      { ...ctx, messageId },
    );
  }

  returnDevice({ deviceId, windowId, at, messageId, ctx }) {
    const device = this.#requireDevice(deviceId);
    const window = this.#requireWindow(windowId);
    const binding = this.#activeBinding(device);
    if (!binding || binding.windowId !== windowId) {
      fail(ErrorCode.UNPROCESSABLE, "设备当前未绑定到该窗口，不能办理交回");
    }
    if (device.status !== "deployed") fail(ErrorCode.CONFLICT, "设备不在领用状态，不能重复交回");
    if (!window.signedMode) {
      fail(ErrorCode.UNPROCESSABLE, "交回前必须先签署独立资料暂存（interim）或保留观察（retention）凭据");
    }
    const ledger = this.#state.ledger.get(windowId) ?? emptyLedger();
    if (window.signedMode === "retention") {
      if (ledger.fullReadoutAt === null) {
        fail(ErrorCode.UNPROCESSABLE, "保留观察路径下，完整读数交付前不能交回设备");
      }
      if (at < this.#policy.sharedFacts.earliestPhysicalReturnIfComplete) {
        fail(
          ErrorCode.UNPROCESSABLE,
          `完整读数最早第 ${this.#policy.sharedFacts.earliestPhysicalReturnIfComplete} 刻才能实物交回`,
        );
      }
    }
    return this.#record(
      EventType.DEVICE_RETURNED,
      { deviceId, windowId, bindingId: binding.id, at },
      { ...ctx, messageId },
    );
  }

  confirmReadiness({ deviceId, at, messageId, ctx }) {
    const device = this.#requireDevice(deviceId);
    if (device.status !== "returned") {
      fail(ErrorCode.CONFLICT, "只有已交回设备可以做清洁质控认可");
    }
    if (at < device.returnedAt + this.#policy.sharedFacts.cleaningMinMinutes) {
      fail(
        ErrorCode.UNPROCESSABLE,
        `清洁质控至少需要 ${this.#policy.sharedFacts.cleaningMinMinutes} 刻，不能与交回同刻完成`,
      );
    }
    return this.#record(
      EventType.READINESS_CONFIRMED,
      { deviceId, at, requires: this.#policy.sharedFacts.reuseRequires },
      { ...ctx, messageId },
    );
  }

  // 实际领取前的资格评估（只登记申请与结论，不改变设备/预约状态）。
  #evaluatePickup(personId, deviceId, at) {
    const device = this.#state.devices.get(deviceId);
    if (!device) return { eligible: false, reasons: [`设备不存在：${deviceId}`], appointmentId: null };
    const reasons = [];
    if (device.status !== "qualified") {
      reasons.push(`设备当前状态为 ${device.status}，未完成“实物交回→清洁质控认可”，不能再发放`);
    }
    const appointments = [...this.#state.appointments.values()].filter((item) => item.personId === personId);
    const usable = appointments
      .filter((item) => item.status === "open" && at >= item.range[0] && at <= item.range[1])
      .sort((a, b) => (a.type === "rescheduled" ? 1 : -1))[0];
    const consentedOriginal = appointments.find((item) => item.type === "original" && item.status === "consented-reschedule");
    if (consentedOriginal && at <= consentedOriginal.range[1]) {
      reasons.push("原预约已由本人同意改约，窗口过后须凭新约签收，原约不能再用于领取");
    }
    if (!usable) reasons.push("当前时刻没有覆盖领取的有效预约（原约须在窗口内，改约须在新约区间）");
    if (reasons.length === 0) return { eligible: true, reasons: [], appointmentId: usable.id };
    return { eligible: false, reasons, appointmentId: null };
  }

  requestPickup({ personId, deviceId, at, messageId, ctx }) {
    const evaluation = this.#evaluatePickup(personId, deviceId, at);
    return this.#record(
      EventType.PICKUP_REQUESTED,
      { personId, deviceId, at, ...evaluation },
      { ...ctx, messageId },
    );
  }

  pickupDevice({ personId, deviceId, windowId, at, messageId, ctx }) {
    const evaluation = this.#evaluatePickup(personId, deviceId, at);
    if (!evaluation.eligible) fail(ErrorCode.UNPROCESSABLE, evaluation.reasons.join("；"));
    const generation = `current-${personId}-generation`;
    const bindingId = `bind-${personId}-${String(Date.now()).slice(-6)}-${at}`;
    return this.#record(
      EventType.DEVICE_PICKED_UP,
      {
        deviceId,
        windowId,
        personId,
        appointmentId: evaluation.appointmentId,
        bindingId,
        generation,
        at,
      },
      { ...ctx, messageId },
    );
  }

  receiveFullReadout({ deviceId, windowId, at, messageId, payload = {}, ctx }) {
    const device = this.#requireDevice(deviceId);
    const binding = this.#activeBinding(device);
    if (!binding || binding.windowId !== windowId) {
      fail(ErrorCode.UNPROCESSABLE, "完整读数只能来自当前绑定到该窗口的设备代际");
    }
    return this.#record(
      EventType.FULL_READOUT_RECEIVED,
      { deviceId, windowId, bindingId: binding.id, generation: binding.generation, at, payload },
      { ...ctx, messageId },
    );
  }

  requestNewObservationReview({ windowId, materialId, at, messageId, ctx }) {
    this.#requireWindow(windowId);
    if (!this.#state.materials.has(materialId)) fail(ErrorCode.NOT_FOUND, `独立资料不存在：${materialId}`);
    return this.#record(
      EventType.REVIEW_REQUESTED,
      { windowId, materialId, at },
      { ...ctx, messageId },
    );
  }

  // 事后补报：设备端按原代际提交。服务只认代际路由，拒绝串入新持有人窗口。
  uploadSupplementaryReading({ deviceId, windowId, generation, at, messageId, payload = {}, ctx }) {
    const device = this.#requireDevice(deviceId);
    const binding = device.bindings.find((item) => item.generation === generation);
    if (!binding) fail(ErrorCode.UNPROCESSABLE, `设备 ${deviceId} 不存在代际 ${generation}，补报无法路由`);
    if (binding.windowId !== windowId) {
      fail(
        ErrorCode.UNPROCESSABLE,
        `代际 ${generation} 属于窗口 ${binding.windowId}，不能拼入窗口 ${windowId} 的新观察段`,
      );
    }
    return this.#record(
      EventType.SUPPLEMENTARY_READING_UPLOADED,
      { deviceId, windowId, generation, bindingId: binding.id, at, payload },
      { ...ctx, messageId },
    );
  }

  logEvidenceQuery({ windowId, at, messageId, ctx }) {
    this.#requireWindow(windowId);
    return this.#record(EventType.EVIDENCE_QUERIED, { windowId, at }, { ...ctx, messageId });
  }

  // ================= 查询（医生端与交接核对） =================

  // 医生端：具体缺哪一项证据。只列证据齐备性，不做任何医学判断。
  evidenceGap(windowId) {
    const window = this.#requireWindow(windowId);
    const device = [...this.#state.devices.values()].find((item) =>
      item.bindings.some((binding) => binding.windowId === windowId),
    );
    const bindings = device ? device.bindings.filter((binding) => binding.windowId === windowId) : [];
    const ledger = this.#state.ledger.get(windowId) ?? emptyLedger();

    const obligationStart = window.enteredAt;
    const obligationEnd = window.range ? window.range[1] : obligationStart;
    const heldRanges = bindings
      .filter((binding) => binding.returnedAt !== null || binding.generation.startsWith(`current-${window.personId}`))
      .map((binding) => [binding.boundAt, binding.returnedAt ?? obligationEnd]);
    const gapRanges = this.#diffRanges(obligationStart, obligationEnd, heldRanges);

    return {
      windowId,
      personId: window.personId,
      signedMode: window.signedMode,
      obligationRange: [obligationStart, obligationEnd],
      items: [
        {
          item: "continuous-device-readings",
          label: "连续设备读数覆盖",
          status: gapRanges.length === 0 ? "satisfied" : "gap",
          heldRanges,
          gapRanges,
          detail:
            gapRanges.length === 0
              ? "观察期内设备持续在户，读数连续"
              : `交回后第 ${gapRanges.map((range) => range.join("-")).join("、")} 刻无连续设备读数`,
        },
        {
          item: "complete-readout",
          label: "完整设备读数交付",
          status: ledger.fullReadoutAt === null ? "missing" : "satisfied",
          receivedAt: ledger.fullReadoutAt,
        },
      ],
      independentMaterials: ledger.materialIds.map((id) => this.#state.materials.get(id)),
      reviewRequests: ledger.reviewRequests,
      supplementary: ledger.supplementary,
      note: "独立来源资料只作暂存与后续复核，不能自动补齐设备读数项；本服务不设医学阈值。",
    };
  }

  #diffRanges(start, end, heldRanges) {
    const covered = new Set();
    for (const [from, to] of heldRanges) {
      for (let tick = Math.max(from, start); tick <= Math.min(to, end); tick += 1) covered.add(tick);
    }
    const gaps = [];
    let gapStart = null;
    for (let tick = start; tick <= end; tick += 1) {
      if (!covered.has(tick) && gapStart === null) gapStart = tick;
      if (gapStart !== null && (covered.has(tick) || tick === end)) {
        const gapEnd = covered.has(tick) ? tick - 1 : tick;
        gaps.push([gapStart, gapEnd]);
        gapStart = null;
      }
    }
    return gaps;
  }

  physicianReviewQueue() {
    return [...this.#state.windows.keys()].map((windowId) => {
      const gap = this.evidenceGap(windowId);
      const missing = gap.items.filter((item) => item.status !== "satisfied").map((item) => item.item);
      return {
        windowId,
        personId: gap.personId,
        missing,
        signedMode: gap.signedMode,
        materials: gap.independentMaterials,
        reviewRequests: gap.reviewRequests,
      };
    });
  }

  deviceLifecycle(deviceId) {
    const device = this.#requireDevice(deviceId);
    return {
      deviceId,
      status: device.status,
      calibrationExpiredAt: device.calibrationExpiredAt,
      returnedAt: device.returnedAt,
      qualifiedAt: device.qualifiedAt,
      // 重绑三步必须是各自独立的事实：实际更换（交回/新绑定）、质控认可、新观察确认。
      steps: [
        ...device.bindings.map((binding) => ({
          step: "actual-rebinding",
          bindingId: binding.id,
          generation: binding.generation,
          windowId: binding.windowId,
          personId: binding.personId,
          boundAt: binding.boundAt,
          returnedAt: binding.returnedAt,
          readoutCompleteAt: binding.readoutCompleteAt,
        })),
        ...(device.qualifiedAt !== null
          ? [{ step: "quality-control-acceptance", qualifiedAt: device.qualifiedAt }]
          : []),
        ...device.bindings
          .filter((binding) => binding.boundAt)
          .map((binding) => ({
            step: "new-observation-confirmation",
            windowId: binding.windowId,
            generation: binding.generation,
            boundAt: binding.boundAt,
          })),
      ],
      bindings: device.bindings,
    };
  }

  // 两位用户分别拿到的观察依据。
  handoverBasis(windowId) {
    const gap = this.evidenceGap(windowId);
    const window = this.#requireWindow(windowId);
    const person = this.#state.persons.get(window.personId);
    const appointments = [...this.#state.appointments.values()].filter((item) => item.windowId === windowId);
    const device = [...this.#state.devices.values()].find((item) =>
      item.bindings.some((binding) => binding.windowId === windowId),
    );
    return {
      windowId,
      personId: window.personId,
      signedMode: window.signedMode,
      evidence: gap,
      appointments,
      deviceGenerations: device
        ? device.bindings.filter((binding) => binding.windowId === windowId).map((binding) => ({
            bindingId: binding.id,
            generation: binding.generation,
            boundAt: binding.boundAt,
            returnedAt: binding.returnedAt,
          }))
        : [],
      personWindows: person ? person.windowIds : [],
    };
  }

  getApplication(applicationId) {
    return this.#state.applications.get(applicationId) ?? fail(ErrorCode.NOT_FOUND, `替用申请不存在：${applicationId}`);
  }

  getAppointment(appointmentId) {
    return this.#state.appointments.get(appointmentId) ?? fail(ErrorCode.NOT_FOUND, `预约不存在：${appointmentId}`);
  }

  listAppointments(personId) {
    return [...this.#state.appointments.values()].filter((item) => item.personId === personId);
  }

  listPickupRequests(personId) {
    return (this.#state.pickupRequests ?? []).filter((item) => item.personId === personId);
  }

  getState() {
    return this.#state;
  }
}
