/** Touch and keyboard-accessible composer actions for NextUp. */
export const ACTIONS_NS = 'nextup.actions'
export type SuggestionActionKey = 'accept' | 'acceptHint' | 'generate' | 'generateHint' | 'generating' | 'empty' | 'busy' | 'noContext' | 'error' | 'previous' | 'previousHint' | 'next' | 'nextHint' | 'kindFollowup' | 'kindProactive' | 'advisorTitle' | 'advisorDismiss' | 'categoryCorrectness' | 'categoryTests' | 'categoryPerformance' | 'categorySecurity' | 'categoryStability' | 'categoryContent' | 'categoryUx' | 'categoryMaintainability' | 'categoryGeneral'
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'nextup.actions': SuggestionActionKey
  }
}
export const actionEn: Record<SuggestionActionKey, string> = {
  accept: 'Accept',
  acceptHint: 'Fill the draft with the selected suggestion without sending',
  generate: 'Suggest',
  generateHint: 'Generate a suggestion from the latest completed turn (uses the configured model)',
  generating: 'Generating…',
  empty: 'No usable suggestion this time. You can try again.',
  busy: 'A suggestion or agent turn is already running. Please wait.',
  noContext: 'Complete a conversation turn first, then generate a suggestion.',
  error: 'Could not generate a suggestion. Check the connection and model settings, then retry.',
  previous: 'Previous suggestion',
  previousHint: 'Show the previous suggestion candidate (Alt+↑)',
  next: 'Next suggestion',
  nextHint: 'Show the next suggestion candidate (Alt+↓)',
  kindFollowup: 'Next step',
  kindProactive: 'Improvement',
  advisorTitle: 'Development suggestions',
  advisorDismiss: 'Dismiss suggestions',
  categoryCorrectness: 'Correctness',
  categoryTests: 'Tests',
  categoryPerformance: 'Performance',
  categorySecurity: 'Security',
  categoryStability: 'Stability',
  categoryContent: 'Content',
  categoryUx: 'UX',
  categoryMaintainability: 'Maintainability',
  categoryGeneral: 'General',
}
export const actionZh: Record<SuggestionActionKey, string> = {
  accept: '采纳',
  acceptHint: '将选中的建议填入草稿，不自动发送',
  generate: '生成建议',
  generateHint: '根据最近一轮已完成对话生成建议（调用已配置的模型）',
  generating: '生成中…',
  empty: '这次没有生成可用建议，可以重试。',
  busy: '正在生成建议或执行对话，请稍候。',
  noContext: '请先完成一轮对话，再生成提示词建议。',
  error: '生成失败，请检查连接和模型设置后重试。',
  previous: '上一条建议',
  previousHint: '显示上一条候选建议（Alt+↑）',
  next: '下一条建议',
  nextHint: '显示下一条候选建议（Alt+↓）',
  kindFollowup: '下一步',
  kindProactive: '改进建议',
  advisorTitle: '开发建议',
  advisorDismiss: '隐藏建议',
  categoryCorrectness: '正确性',
  categoryTests: '测试',
  categoryPerformance: '性能',
  categorySecurity: '安全',
  categoryStability: '稳定性',
  categoryContent: '内容',
  categoryUx: '用户体验',
  categoryMaintainability: '可维护性',
  categoryGeneral: '通用',
}
