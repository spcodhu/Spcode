/**
 * Super Agent V2 纯领域包：会话/轮次/确认状态机、授权 Gate、IM 映射规则。
 * wire 类型唯一事实源在 @spcode/shared/superagent；本包不依赖 Node / DOM 运行时。
 */

export * from "./engine.js";
export * from "./im.js";
export * from "./model.js";
export * from "./policy.js";
export * from "./time.js";
