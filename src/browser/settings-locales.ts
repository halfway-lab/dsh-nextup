/**
 * Locale copy for the nextup settings card.
 * @module @studyzy/dsh-client-ui-nextup/settings-locales
 */

/** Locale keys the settings card renders. */
export type NextUpSettingsLocaleKey =
  | 'title'
  | 'description'
  | 'provider'
  | 'providerHint'
  | 'model'
  | 'modelHint'
  | 'acceptKey'
  | 'acceptKeyHint'
  | 'record'
  | 'recording'
  | 'candidates'
  | 'candidatesHint'
  | 'mode'
  | 'modeHint'
  | 'modeFollowup'
  | 'modeMixed'
  | 'pressKeys'
  | 'followRoute'
  | 'overridden'
  | 'reset'
  | 'readOnly'
  | 'save'
  | 'saving'
  | 'discard'
  | 'unsaved'
  | 'saveFailed'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'nextup.settings': NextUpSettingsLocaleKey
  }
}

/** English copy for the card. */
export const en: Record<NextUpSettingsLocaleKey, string> = {
  title: 'NextUp suggestions',
  description: 'Candidates, model, and shortcut for next-step suggestions',
  provider: 'Provider',
  providerHint: 'Registered pi-ai provider; choose "follow session route" to use the session model.',
  model: 'Model',
  modelHint: 'A model of the selected provider; choose "follow session route" to use the session model.',
  acceptKey: 'Accept shortcut',
  acceptKeyHint: 'Click Record shortcut, then press the key (or key combo) you want; Escape cancels.',
  record: 'Record shortcut',
  recording: 'Recording… press Escape to cancel',
  candidates: 'Suggestions per turn',
  candidatesHint: 'How many next-step candidates one completed turn may offer (1–5, default 3).',
  mode: 'Suggestion mode',
  modeHint: 'Advisor-led mixed mode proactively reviews the latest work for concrete improvements across correctness, tests, performance, security, stability and content. Follow-up only restores the conservative v0.1 predictor.',
  modeFollowup: 'Follow-up only (v0.1 behavior)',
  modeMixed: 'Advisor-led mixed (default)',
  pressKeys: 'Press keys…',
  followRoute: 'Follow session route',
  overridden: 'overridden',
  reset: 'Reset',
  readOnly: 'Settings are read-only in this deployment.',
  save: 'Save',
  saving: 'Saving…',
  discard: 'Discard',
  unsaved: 'Unsaved',
  saveFailed: 'Save failed; the host rejected the values.',
}

/** Simplified Chinese copy for the card. */
export const zh: Record<NextUpSettingsLocaleKey, string> = {
  title: 'NextUp 下一步建议',
  description: '设置下一步建议的候选数、模型和采纳快捷键',
  provider: '提供方',
  providerHint: '已注册的 pi-ai provider；选择"跟随会话路由"则使用会话模型。',
  model: '模型',
  modelHint: '所选 provider 的模型；选择"跟随会话路由"则使用会话模型。',
  acceptKey: '接受快捷键',
  acceptKeyHint: '点击「录制快捷键」，再按下你想用的按键（或组合键）；按 Esc 取消。',
  record: '录制快捷键',
  recording: '录制中…按 Esc 取消',
  candidates: '每轮候选数',
  candidatesHint: '每轮最多生成几条候选建议（1–5，默认 3；设为 1 即单条建议）。',
  mode: '建议模式',
  modeHint: '顾问式混合模式会主动审阅最近的工作，从正确性、测试、性能、安全、稳定性、内容等维度给出具体改进；仅下一步则回到 v0.1 的保守预测。',
  modeFollowup: '仅下一步（v0.1 行为）',
  modeMixed: '顾问式混合（默认）',
  pressKeys: '请按键…',
  followRoute: '跟随会话路由',
  overridden: '已覆盖',
  reset: '重置',
  readOnly: '当前部署下设置为只读。',
  save: '保存',
  saving: '保存中…',
  discard: '放弃',
  unsaved: '未保存',
  saveFailed: '保存失败：宿主拒绝了该值。',
}
