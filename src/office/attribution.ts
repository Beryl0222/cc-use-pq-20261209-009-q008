/**
 * 换台认定的对外入口别名模块。规范实现位于 ./swap.js 与 ./handoff.js，
 * 这里统一再导出，便于按“归属/认定”语义引用同一套能力。
 */
export * from "./swap.js";
export {
  HandoffRegister,
  ingestHandoffFile,
  ingestHandoffs,
  confirmHandoffEvidence
} from "./handoff.js";
export type {
  HandoffRecord,
  SwapDeclaration,
  HandoffEvidence,
  HandoffInput
} from "../tape/handoff.js";
export {encodeHandoff,photoDigest,HandoffBatches} from "../tape/handoff.js";
