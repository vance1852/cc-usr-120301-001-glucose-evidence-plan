import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "../src/handover/server.mjs";

function start() {
  const server = createServer();
  return new Promise((resolve) => {
    server.listen(0, () => {
      const { port } = server.address();
      resolve({ server, port, base: `http://localhost:${port}` });
    });
  });
}

const jsonRequest = async (base, path, init) => {
  const response = await fetch(`${base}${path}`, {
    headers: { "content-type": "application/json" },
    ...init,
  });
  return { status: response.status, body: await response.json() };
};

test("HTTP：健康检查声明仅合成数据、无医学建议", async () => {
  const { server, base } = await start();
  try {
    const { status, body } = await jsonRequest(base, "/health");
    assert.equal(status, 200);
    assert.equal(body.medicalAdvice, false);
    assert.equal(body.scope, "synthetic-handover");
  } finally {
    server.close();
  }
});

test("HTTP：医生端可查具体缺哪一项证据", async () => {
  const { server, base } = await start();
  try {
    const { status, body } = await jsonRequest(base, "/branches/0/gap/W-A");
    assert.equal(status, 200);
    const items = Object.fromEntries(body.items.map((item) => [item.item, item.status]));
    assert.equal(items["continuous-device-readings"], "gap");
    assert.equal(items["complete-readout"], "missing");
    assert.equal(body.independentMaterials[0].status, "stashed");
  } finally {
    server.close();
  }
});

test("HTTP：现场完整办理申请、复核与补报，串段补报被拒", async () => {
  const { server, base } = await start();
  try {
    const loan = await jsonRequest(base, "/writable/loan-application", {
      method: "POST",
      body: JSON.stringify({ applicationId: "http-1", deviceId: "S1", applicantWindowId: "W-A", at: 23, messageId: "http-loan" }),
    });
    assert.equal(loan.status, 201);
    assert.equal(loan.body.event.payload.impact.options.retention.secondUserMissesExistingAppointment, true);

    const badReview = await jsonRequest(base, "/writable/manual-review", {
      method: "POST",
      body: JSON.stringify({ applicationId: "http-1", at: 24, option: "retention", reviewerId: "desk", impactStatement: " " }),
    });
    assert.equal(badReview.status, 400);

    const review = await jsonRequest(base, "/writable/manual-review", {
      method: "POST",
      body: JSON.stringify({ applicationId: "http-1", at: 24, option: "retention", reviewerId: "desk", impactStatement: "B 改约 30-31", messageId: "http-rev" }),
    });
    assert.equal(review.status, 201);

    const misroute = await jsonRequest(base, "/writable/supplementary", {
      method: "POST",
      body: JSON.stringify({ deviceId: "S1", windowId: "W-B", generation: "old-A-generation", at: 29, messageId: "http-bad" }),
    });
    assert.equal(misroute.status, 422);

    const ok = await jsonRequest(base, "/writable/supplementary", {
      method: "POST",
      body: JSON.stringify({ deviceId: "S1", windowId: "W-A", generation: "old-A-generation", at: 29, messageId: "http-good" }),
    });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.event.payload.windowId, "W-A");

    const duplicate = await jsonRequest(base, "/writable/supplementary", {
      method: "POST",
      body: JSON.stringify({ deviceId: "S1", windowId: "W-A", generation: "old-A-generation", at: 29, messageId: "http-good" }),
    });
    assert.equal(duplicate.body.duplicate, true);
  } finally {
    server.close();
  }
});

test("HTTP：未知路由返回 404 领域错误结构", async () => {
  const { server, base } = await start();
  try {
    const { status, body } = await jsonRequest(base, "/nope");
    assert.equal(status, 404);
    assert.equal(body.error, "NOT_FOUND");
  } finally {
    server.close();
  }
});
