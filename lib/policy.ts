/**
 * M5 工具策略引擎（代码配置版）。
 *
 * 契约见 `09-项目二-MCP-Studio/11-M5-设计.md`：
 * - `decide(tool)` 返回 `{ action, risk, reason }`
 * - 规则**按顺序**匹配，先命中先返回；未命中走默认 allow
 *
 * 默认规则（M5 不提供 UI 编辑，后续可在此扩展）：
 *   1. 写文件类（write_file / edit_file / create_directory / move_file / copy_file）
 *      → deny / high（M5 不开放写文件）
 *   2. 上线回滚类（deploy / rollback）
 *      → require_approval / high（必须人工确认）
 *   3. 其它工具（search_code / read_file / echo / add / status / list 等）
 *      → allow（只读或安全）
 *
 * 设计约束：
 * - 纯函数、无副作用、无 IO：便于单元测试（T15）与后续前端展示规则。
 * - 只按「工具名」判定：M5 的规则不依赖参数；需要按参数判定时在 `decide` 增加第二个入参。
 * - 未知工具默认 allow：策略只拦「已知危险」，避免第三方 MCP server 的新工具全部不可用；
 *   M6 若接入不可信 server，应改成默认 deny（fail-closed）。
 */

/** 策略动作：允许 / 拒绝 / 需要人工审批。 */
export type PolicyAction = "allow" | "deny" | "require_approval";

/** 风险等级：低 / 中 / 高。 */
export type RiskLevel = "low" | "medium" | "high";

/** 一次策略判定的结果。 */
export type PolicyDecision = {
  action: PolicyAction;
  risk: RiskLevel;
  reason: string;
};

/** 一条策略规则：命中 `tools` 之一即返回 `action` / `risk` / `reason`。 */
export type PolicyRule = {
  /** 匹配的工具名（精确匹配，大小写敏感）。 */
  tools: readonly string[];
  action: PolicyAction;
  risk: RiskLevel;
  /** 理由模板，`{tool}` 会被替换成实际工具名。 */
  reason: string;
};

/** 写文件工具：M5 默认拒绝（不开放文件写入）。 */
export const FILE_WRITE_TOOLS = [
  "write_file",
  "edit_file",
  "create_directory",
  "move_file",
  "copy_file",
] as const;

/** 上线 / 回滚工具：高危，必须人工审批。 */
export const OPS_APPROVAL_TOOLS = ["deploy", "rollback"] as const;

/**
 * 默认策略规则（有序）。
 *
 * 顺序即优先级：写文件 deny 优先于其它规则；新增规则时注意插在正确位置。
 */
export const POLICY_RULES: readonly PolicyRule[] = [
  {
    tools: FILE_WRITE_TOOLS,
    action: "deny",
    risk: "high",
    reason: "写文件工具在 M5 默认策略下被禁止（不开放文件写入）",
  },
  {
    tools: OPS_APPROVAL_TOOLS,
    action: "require_approval",
    risk: "high",
    reason: "属于上线/回滚类高危操作，需要人工审批",
  },
];

/**
 * 只读 / 安全工具名单：命中时默认 allow 且风险记 low。
 *
 * 不在名单里的工具仍然 allow（默认放行未知工具），但风险记 medium，
 * 便于前端在 trace 里用不同颜色展示。
 */
export const READ_ONLY_TOOLS = [
  "search_code",
  "read_file",
  "read_text_file",
  "read_multiple_files",
  "list_directory",
  "list_allowed_directories",
  "directory_tree",
  "get_file_info",
  "search_files",
  "echo",
  "add",
  "status",
] as const;

/** 把规则里的 `{tool}` 模板替换成实际工具名。 */
function fillReason(template: string, tool: string): string {
  return template.replaceAll("{tool}", tool);
}

/** 是否只读 / 安全工具（用于默认规则的风险分级）。 */
function isReadOnlyTool(tool: string): boolean {
  return (READ_ONLY_TOOLS as readonly string[]).includes(tool);
}

/**
 * 对工具名做一次判定。
 *
 * @param toolName 工具名（MCP server 暴露的原始 name，例如 `deploy`）。
 *                 空字符串 / 非字符串按未知工具处理（allow / medium）。
 */
export function decide(toolName: string): PolicyDecision {
  const tool = typeof toolName === "string" ? toolName.trim() : "";

  for (const rule of POLICY_RULES) {
    if (!rule.tools.includes(tool)) continue;
    return {
      action: rule.action,
      risk: rule.risk,
      reason: fillReason(rule.reason, tool || "该工具"),
    };
  }

  const readOnly = isReadOnlyTool(tool);
  return {
    action: "allow",
    risk: readOnly ? "low" : "medium",
    reason: readOnly
      ? "只读 / 安全工具，允许直接执行"
      : "不在高危工具名单内，默认允许（未知工具，风险 medium）",
  };
}

/** 规则的人类可读摘要（调试 / 后续 UI 展示用）。 */
export function describePolicyRules(): Array<{
  tools: string[];
  action: PolicyAction;
  risk: RiskLevel;
  reason: string;
}> {
  return POLICY_RULES.map((rule) => ({
    tools: [...rule.tools],
    action: rule.action,
    risk: rule.risk,
    reason: rule.reason,
  }));
}
