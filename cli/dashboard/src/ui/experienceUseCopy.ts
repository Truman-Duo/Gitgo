import type { ExperienceUseOutcome } from "../backend/experiencePending.js";
import type { Copy } from "./pageContract.js";

export const useOutcomeCaption: Copy = { en: "How the reference was used", zh: "本次如何使用参考经验" };
export const useOutcomeLabels: Record<ExperienceUseOutcome, Copy> = {
  adopted: { en: "Used as-is", zh: "直接沿用" },
  adapted: { en: "Adapted for this task", zh: "调整后使用" },
  rejected: { en: "Ruled out with reasons", zh: "有依据地排除" },
  idea: { en: "Idea still to test", zh: "形成待验证的想法" },
};
