// 交接服务的领域错误。代码只描述办理规则（证据是否齐全、步骤是否合规），
// 不包含任何医学阈值、诊断或治疗判断。
export class HandoverDomainError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "HandoverDomainError";
    this.code = code;
    this.details = details;
  }
}

export const ErrorCode = Object.freeze({
  VALIDATION: "VALIDATION",
  NOT_FOUND: "NOT_FOUND",
  CONFLICT: "CONFLICT",
  UNPROCESSABLE: "UNPROCESSABLE",
  UNAUTHORIZED: "UNAUTHORIZED",
});

export const fail = (code, message, details = {}) => {
  throw new HandoverDomainError(code, message, details);
};
