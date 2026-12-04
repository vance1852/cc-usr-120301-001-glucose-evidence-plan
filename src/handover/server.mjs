// 零依赖 HTTP 接入层：把办理命令暴露为本地 JSON 接口。
// 仅处理合成观察记录与设备领还台账，不含任何医学阈值或治疗建议。
// 启动：node src/handover/server.mjs（默认端口 8787，可用 PORT 覆盖）。
import http from "node:http";
import { HandoverService, Role } from "./service.mjs";
import { EventStore } from "./store.mjs";
import { buildPolicy, loadHandoverScenario, replayBranch, PERSON_WINDOW } from "./replay.mjs";
import { HandoverDomainError } from "./errors.mjs";

// 启动时用分支回放预载两套独立台账（每个分支一个服务实例，互不影响）。
function preload() {
  const scenario = loadHandoverScenario();
  return {
    scenario,
    branches: [0, 1].map((index) => replayBranch(scenario, index)),
  };
}

const readJson = (request) =>
  new Promise((resolve, reject) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1_000_000) reject(new Error("请求体过大"));
    });
    request.on("end", () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new HandoverDomainError("VALIDATION", "请求体不是合法 JSON"));
      }
    });
    request.on("error", reject);
  });

const send = (response, status, payload) => {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(payload, null, 2));
};

// 为现场办理保留一个可写的空白服务实例（与回放台账分离）。
function createWritableService() {
  const scenario = loadHandoverScenario();
  const store = new EventStore();
  store.append({
    type: "device-picked-up",
    payload: {
      deviceId: "S1", windowId: PERSON_WINDOW.A, personId: "A",
      appointmentId: "appt-A-baseline", bindingId: "bind-A-baseline",
      generation: "old-A-generation", at: 19,
    },
    messageId: "seed-binding-A", actorId: "A", role: Role.MEMBER, observedAt: 19, recordedAt: null,
  });
  const service = new HandoverService(store, buildPolicy(scenario));
  service.openWindow({ windowId: PERSON_WINDOW.A, personId: "A", at: 19, messageId: "w-a", ctx: { role: Role.MEMBER } });
  service.openWindow({ windowId: PERSON_WINDOW.B, personId: "B", at: 22, messageId: "w-b", ctx: { role: Role.STATION } });
  service.registerRecipient({ personId: "B", windowId: PERSON_WINDOW.B, at: 22, messageId: "reg-b", ctx: { role: Role.STATION } });
  return service;
}

export function createServer() {
  const { scenario, branches } = preload();
  const writable = createWritableService();

  const handler = async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    const route = `${request.method} ${url.pathname}`;
    try {
      if (route === "GET /health") return send(response, 200, { ok: true, scope: "synthetic-handover", medicalAdvice: false });

      if (route === "GET /branches") {
        return send(response, 200, branches.map((branch) => ({
          branch: branch.branchIndex,
          decision: branch.decision,
          expected: scenario.branches[branch.branchIndex].expected,
          eventCount: branch.store.events().length,
        })));
      }

      const branchMatch = url.pathname.match(/^\/branches\/(\d)\/(gap|lifecycle|basis)\/([\w-]+)$/);
      if (request.method === "GET" && branchMatch) {
        const [, indexText, view, key] = branchMatch;
        const branch = branches[Number(indexText)];
        if (!branch) throw new HandoverDomainError("NOT_FOUND", "分支不存在");
        const service = branch.service;
        if (view === "gap") return send(response, 200, service.evidenceGap(key));
        if (view === "lifecycle") return send(response, 200, service.deviceLifecycle(key));
        return send(response, 200, service.handoverBasis(key));
      }

      if (route === "GET /physician/queue") {
        const index = Number(url.searchParams.get("branch") ?? 0);
        const branch = branches[index];
        if (!branch) throw new HandoverDomainError("NOT_FOUND", "分支不存在");
        return send(response, 200, branch.service.physicianReviewQueue());
      }

      // 现场可写接口：申请、复核、补报。
      if (request.method === "POST" && url.pathname === "/writable/loan-application") {
        const body = await readJson(request);
        const result = writable.submitLoanApplication({
          ...body,
          ctx: { actorId: body.actorId ?? "station", role: Role.STATION, observedAt: body.at },
        });
        return send(response, 201, result);
      }
      if (request.method === "POST" && url.pathname === "/writable/manual-review") {
        const body = await readJson(request);
        const result = writable.recordManualReview({
          ...body,
          ctx: { actorId: body.reviewerId ?? "desk", role: Role.STATION, observedAt: body.at },
        });
        return send(response, 201, result);
      }
      if (request.method === "POST" && url.pathname === "/writable/supplementary") {
        const body = await readJson(request);
        const result = writable.uploadSupplementaryReading({
          ...body,
          ctx: { actorId: body.actorId ?? "S1", role: Role.DEVICE, observedAt: body.at },
        });
        return send(response, 201, result);
      }
      if (route === "GET /writable/events") {
        return send(response, 200, writable.events);
      }

      throw new HandoverDomainError("NOT_FOUND", `没有该路由：${route}`);
    } catch (error) {
      if (error instanceof HandoverDomainError) {
        const status = { VALIDATION: 400, UNAUTHORIZED: 403, NOT_FOUND: 404, CONFLICT: 409, UNPROCESSABLE: 422 }[error.code] ?? 400;
        return send(response, status, { error: error.code, message: error.message, details: error.details });
      }
      return send(response, 500, { error: "INTERNAL", message: error.message });
    }
  };

  return http.createServer(handler);
}

const invokedDirectly = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (invokedDirectly) {
  const port = Number(process.env.PORT ?? 8787);
  createServer().listen(port, () => {
    console.log(`合成观察交接服务已启动：http://localhost:${port}（仅合成数据，无医学建议）`);
    console.log("可用：GET /branches、GET /branches/0/gap/W-A、GET /physician/queue?branch=0、POST /writable/loan-application");
  });
}
