// 端到端办理核对：让设备端与服务站实际提交一次替用申请、人工复核及事后补报，
// 回放 handover-scenario.json 的两个分支，并核对两位用户分别拿到什么观察依据、
// 原预约如何接续、新预约此刻能否实际领到设备。
// 全程处理合成观察记录，不含任何医学建议。
import { loadHandoverScenario, replayBranch, PERSON_WINDOW, APPLICATION_ID } from "./replay.mjs";

const branchName = (decision) =>
  (decision === "early-return"
    ? "分支一 · 先交回（interim）"
    : "分支二 · 保留设备（retention）");

const yesNo = (value) => (value ? "是" : "否");

function printTimeline(trace) {
  for (const entry of trace) {
    const [tick, kind, subject, object, credential] = entry.raw;
    const extra = Array.isArray(credential) ? ` ${credential.join("-")}` : credential ? ` ${credential}` : "";
    const origin = entry.origin === "derived" ? "〔显式办理〕" : entry.origin === "followup" ? "〔共同事后〕" : "";
    console.log(`  t${String(tick).padStart(2)} ${kind}${extra} — ${subject}→${object ?? ""} ${origin}=> ${entry.eventType}`);
  }
}

function printGap(gap) {
  for (const item of gap.items) {
    const rangeText = item.gapRanges ? `，缺口时刻 ${item.gapRanges.map((range) => range.join("-")).join("、")}` : "";
    console.log(`    - ${item.label}：${item.status}${rangeText}`);
  }
  if (gap.independentMaterials.length) {
    for (const material of gap.independentMaterials) {
      console.log(
        `    - 独立资料 ${material.id}：${material.status}（来源 ${material.sourceId}，后续复核请求 ${material.followUpRequestedAt ?? "无"}）`,
      );
    }
  }
}

function printBranch(result) {
  const { summary, decision } = result;
  console.log(`\n================ ${branchName(decision)} ================`);
  console.log("\n时间线（合成时钟）：");
  printTimeline(result.trace);

  console.log("\n1) 替用申请与人工复核：");
  const { application } = summary;
  console.log(`  申请 ${application.id}（t${application.submittedAt} 提交，设备 ${application.deviceId}，无备机：${yesNo(application.impact.noSpare)}）`);
  for (const option of Object.values(application.impact.options)) {
    console.log(`  - ${option.label}：第二位用户错过现有预约=${yesNo(option.secondUserMissesExistingAppointment)}`);
    console.log(`    影响说明：${option.statement}`);
  }
  const review = summary.reviews[0];
  console.log(`  人工复核 ${review.recordId}（t${review.at}，复核人 ${review.reviewerId}）选择 ${review.option}`);
  console.log(`  复核记录的影响说明：${review.impactStatement}`);

  console.log("\n2) 第一位用户 A 拿到的观察依据：");
  console.log(`  签署路径：${summary.windowA.signedMode}`);
  printGap(summary.gapA);
  console.log(`  补报条目数：${summary.gapA.supplementary.length}（代际 ${summary.gapA.supplementary[0]?.generation ?? "—"}，只进 W-A 台账）`);

  console.log("\n3) 第二位用户 B 的预约接续与实领：");
  for (const appointment of summary.appointmentsB) {
    console.log(
      `  - 预约 ${appointment.id} [${appointment.type}] 区间 ${appointment.range.join("-")} 状态 ${appointment.status}` +
      (appointment.fulfilledAt ? `，实领于 t${appointment.fulfilledAt}` : "，尚未实领"),
    );
  }
  for (const request of summary.pickupRequestsB) {
    console.log(`  - t${request.at} 领取请求：eligible=${yesNo(request.eligible)}${request.reasons.length ? `；原因：${request.reasons.join("；")}` : ""}`);
  }
  const bBinding = summary.device.bindings.find((binding) => binding.personId === "B");
  console.log(`  B 实际领用的设备代际：${bBinding ? bBinding.generation : "尚未领用"}（旧代际 old-A-generation 不随设备转移）`);

  console.log("\n4) 医生复核队列（只列缺哪一项证据，不含阈值）：");
  for (const queue of summary.physicianQueue) {
    console.log(`  - 窗口 ${queue.windowId}（用户 ${queue.personId}）缺失：${queue.missing.join("、") || "无"}`);
  }
}

function assert(condition, message) {
  if (!condition) {
    console.error(`断言失败：${message}`);
    process.exitCode = 1;
  }
}

function verify(result) {
  const { summary, decision } = result;
  const checks = [];
  const check = (condition, message) => {
    checks.push({ condition, message });
    assert(condition, message);
  };

  // 重绑三步必须是独立事实，不能合并。
  const steps = summary.device.steps.map((step) => step.step);
  check(steps.includes("actual-rebinding"), "重绑事实存在：实际更换");
  check(steps.includes("quality-control-acceptance"), "重绑事实存在：质控认可");
  check(steps.includes("new-observation-confirmation"), "重绑事实存在：新观察确认");

  // 原预约不可被改写：原约始终保留，改约只新增记录。
  const originalB = summary.appointmentsB.find((appt) => appt.type === "original");
  check(originalB.range.join("-") === "22-27", "B 的原预约区间 22-27 始终不变");

  // 补报不能串到新窗口。
  const bBinding = summary.device.bindings.find((binding) => binding.personId === "B");
  check(summary.gapB.supplementary.length === 0, "事后补报不进入 B 的新窗口台账");
  if (bBinding) check(bBinding.generation !== "old-A-generation", "B 拿到的是新代际，不是 A 的旧代际");
  check(summary.gapA.supplementary.length === 1, "A 窗口收到 1 条旧代际事后补报");
  check(summary.gapA.supplementary[0].generation === "old-A-generation", "补报按 old-A-generation 路由回 W-A");

  // 医生能查到具体缺项。
  const queueA = summary.physicianQueue.find((queue) => queue.windowId === PERSON_WINDOW.A);
  check(queueA.missing.includes("complete-readout") || decision === "retention", "医生队列能反映完整读数是否缺失");

  if (decision === "early-return") {
    check(summary.gapA.items.find((item) => item.item === "continuous-device-readings").status === "gap", "先交回导致 A 连续读数有缺口");
    check(summary.gapA.items.find((item) => item.item === "complete-readout").status === "missing", "先交回时完整读数缺失，独立资料仅暂存");
    check(summary.gapA.independentMaterials[0].status === "stashed", "独立资料 F3 为暂存状态");
    check(summary.gapA.reviewRequests.length === 1, "A 已提交后续复核请求");
    check(originalB.status === "open", "原约保持开放，B 当窗实领");
    check(originalB.fulfilledAt === 26, "B 在原窗口 t26 实际领取");
    check(bBinding.generation === "current-B-generation", "B 当窗领取新代际 current-B-generation");
    const t26 = summary.pickupRequestsB.find((request) => request.at === 26);
    check(t26.eligible === true, "t26 领取请求通过：设备已质控且原约有效，B 当窗实际领取");
    const t27 = summary.pickupRequestsB.find((request) => request.at === 27);
    check(t27.eligible === false && t27.reasons.some((reason) => reason.includes("deployed")),
      "t27 再次申领不发放：设备已在 B 手中；原约本身仍有效且已履行，区别于无设备可领");
    check(summary.application.impact.options.retention.secondUserMissesExistingAppointment === true, "申请已说明保留路径会让 B 错过现有预约");
  } else {
    check(summary.gapA.items.every((item) => item.status === "satisfied"), "保留设备后 A 原观察证据齐备、无缺口");
    check(summary.gapA.items.find((item) => item.item === "complete-readout").status === "satisfied", "完整读数已交付");
    const rescheduled = summary.appointmentsB.find((appt) => appt.type === "rescheduled");
    check(Boolean(rescheduled) && rescheduled.range.join("-") === "30-31", "B 已签署 30-31 新约，原约不改写");
    check(originalB.status === "consented-reschedule", "原约标记为本人同意改约");
    check(originalB.fulfilledAt === null, "原约未被履行");
    check(rescheduled.fulfilledAt === 30, "B 在新约 t30 才实际领取");
    const t26 = summary.pickupRequestsB.find((request) => request.at === 26);
    check(t26.eligible === false, "t26 当窗领取被拒绝（设备未交回/未质控且已改约）");
    const t30 = summary.pickupRequestsB.find((request) => request.at === 30);
    check(t30.eligible === true, "t30 凭新约可实际领取");
    check(summary.application.impact.options["early-return"].secondUserMissesExistingAppointment === false, "申请已说明先交回路径 B 不会错过现有预约");
  }

  console.log(`\n核对结果（${branchName(decision)}）：${checks.filter((item) => item.condition).length}/${checks.length} 通过`);
  for (const item of checks) console.log(`  ${item.condition ? "PASS" : "FAIL"}  ${item.message}`);
  return checks;
}

function main() {
  const scenario = loadHandoverScenario();
  console.log("居家健康监测设备回收 · 观察交接合成演练（无医学阈值/治疗建议）");
  console.log(`场景：${scenario.contract.device} 校准到期回收，A 在窗（${scenario.contract.A.window.join("-")}），B 预约实领窗口（${scenario.contract.B.window.join("-")}），备机数 ${scenario.contract.spareCount}`);
  const allChecks = [];
  for (let branchIndex = 0; branchIndex < scenario.branches.length; branchIndex += 1) {
    const result = replayBranch(scenario, branchIndex);
    printBranch(result);
    allChecks.push(...verify(result));
  }
  const failed = allChecks.filter((item) => !item.condition);
  console.log(`\n总计 ${allChecks.length} 项核对，失败 ${failed.length} 项。申请编号示例：${APPLICATION_ID}`);
  if (failed.length) process.exit(1);
}

main();
