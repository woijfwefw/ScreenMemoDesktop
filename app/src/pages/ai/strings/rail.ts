/**
 * M1 Rail 的英文词典：中文原文 → English（i18n.ts 合并进 EN；核心词典里已有的 key 以核心为准，
 * 例如「对话」= Chat、「今天」「昨天」「撤销」「关闭」「保存」「取消」）。
 * 只放这个模块自己的界面文案；文案来自规格附录 A.1 / A.2。不要 import 任何东西。
 *
 * 「置顶{group}」：同一句「置顶」在分组标题里是 Pinned、在菜单里是动作 Pin。分组标题用 tf(key, { group: "" })，
 * 不显示的 {group} 占位符只用来把两处分成两个 key（中文照样显示「置顶」）。
 */
export default {
  // 标题栏（A.1）
  "对话列表": "Chat list",
  "新对话": "New chat",
  "本对话": "This chat",
  "重命名": "Rename",
  "置顶": "Pin",
  "取消置顶": "Unpin",
  "导出整段对话…": "Export whole chat…",
  "本对话详情": "Chat details",
  "删除对话": "Delete chat",
  "对话标题": "Chat title",
  // 会话栏（A.2）
  "搜索对话内容…": "Search chats…",
  "清空搜索": "Clear search",
  "置顶{group}": "Pinned{group}",
  "更早": "Earlier",
  "草稿": "Draft",
  "草稿 · 来自时间线": "Draft · from Timeline",
  "草稿 · 来自动态": "Draft · from Moments",
  "草稿 · 来自搜索": "Draft · from Search",
  "没有匹配的对话": "No matching chats",
  "正在加载…": "Loading…",
  "更多": "More",
  // 导出结果（toast）
  "已导出整段对话": "Chat exported",
  "已导出：{file}": "Exported: {file}",
  "导出失败：{e}": "Export failed: {e}",
} as Record<string, string>;
