export type FeishuTaskIntent = "GREETING" | "QUESTION" | "RESEARCH" | "TASK";

const GREETING =
  /^(?:你好|您好|哈喽|嗨|在吗|早上好|上午好|下午好|晚上好|hi|hello|hey|good\s+(?:morning|afternoon|evening))[\s!！。~～]*$/iu;
const RESEARCH =
  /(?:调研|研究|分析|比较|对比|评估|调查|梳理|审查|审计|只读|看看|查看|检查|read[ -]?only|research|investigate|analy[sz]e|compare|review|inspect)/iu;
const QUESTION =
  /(?:[?？]|吗\s*$|呢\s*$|为什么|是什么|什么是|怎么(?:样|办|做|用|实现)|如何|哪些|哪里|是否|能否|解释|介绍|说明|请问|请教|who\b|what\b|why\b|how\b|where\b|when\b|which\b|explain\b)/iu;
const WRITE_INTENT =
  /(?:修改|修复|实现|开发|添加|新增|创建|删除|移除|重构|优化|改造|部署|发布|推送|提交|合并|安装|升级|执行|运行|写入|落地|上线|fix\b|implement\b|develop\b|add\b|create\b|delete\b|remove\b|refactor\b|deploy\b|publish\b|push\b|commit\b|merge\b|install\b|upgrade\b|execute\b|write\b)/iu;

/**
 * 授权群内的执行意图分桶。这里只做高置信度、确定性的分类，不消耗模型额度。
 * 任何含写入/外向动作的文本都失败关闭为 TASK，继续走计划审批。
 */
export function classifyFeishuIntent(text: string): FeishuTaskIntent {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "TASK";
  if (GREETING.test(normalized)) return "GREETING";
  if (WRITE_INTENT.test(normalized)) return "TASK";
  if (RESEARCH.test(normalized)) return "RESEARCH";
  if (QUESTION.test(normalized) || /^[\w+\-*/=（）()\s]+(?:等于|是多少)/iu.test(normalized)) return "QUESTION";
  return "TASK";
}

export function isAutoApprovedIntent(intent: FeishuTaskIntent): intent is "QUESTION" | "RESEARCH" {
  return intent === "QUESTION" || intent === "RESEARCH";
}
