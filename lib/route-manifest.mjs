/**
 * 【OPTIMIZE】体验 lib/route-manifest.mjs —— 路由清单（插件「工具列表」的等价物）。
 *
 * 本插件不是 MCP 插件、不声明 MCP tool；它的工具面是 /api/xiaoyu-novel/* 路由
 * （面板与 agent 经 bash/curl 调用）、Agent 预设、技能与 CLI。这里给每条常用路由
 * 配一句描述与参数说明，GET /api/xiaoyu-novel/routes 一次吐出——人和 agent 都不用
 * 翻源码找接口。纯数据、零依赖；与实际路由的一致性由测试兜底（test/routes-wired）。
 */

/** @type {{ method: string, route: string, description: string, params?: Array<{ name: string, type: string, required?: boolean, description: string }> }[]} */
export const ROUTE_MANIFEST = [
  { method: 'GET', route: 'panel', description: '独立版创作台面板（HTML，现读磁盘）' },
  { method: 'GET', route: 'state', description: '整份状态快照（章节/角色/伏笔/关系/项目）', params: [
    { name: 'path', type: 'string', required: true, description: '工作区绝对路径' },
    { name: 'novel', type: 'string', description: '书目录（工作区多本书时必带）' } ] },
  { method: 'GET', route: 'check', description: '静态体检：格式、枚举、台账防污染（引用的章必须真实存在且已写到）、合规硬禁词', params: [
    { name: 'path', type: 'string', required: true, description: '工作区绝对路径' }, { name: 'novel', type: 'string', description: '书目录' } ] },
  { method: 'GET', route: 'gate', description: '单章门禁分（人味指数/人写度/章末钩子）', params: [
    { name: 'path', type: 'string', required: true, description: '工作区绝对路径' }, { name: 'novel', type: 'string', description: '书目录' },
    { name: 'file', type: 'string', required: true, description: '章节文件名，如 v01-c001.md' } ] },
  { method: 'GET', route: 'consistency', description: '一致性扫描（属性/时间线冲突）', params: [
    { name: 'path', type: 'string', required: true, description: '工作区绝对路径' }, { name: 'novel', type: 'string', description: '书目录' } ] },
  { method: 'GET', route: 'compliance', description: '合规体检（三级词库逐章扫描）', params: [
    { name: 'path', type: 'string', required: true, description: '工作区绝对路径' }, { name: 'novel', type: 'string', description: '书目录' } ] },
  { method: 'GET', route: 'chapter-context', description: '写作上下文包（前情/出场/活跃伏笔）', params: [
    { name: 'path', type: 'string', required: true, description: '工作区绝对路径' }, { name: 'novel', type: 'string', description: '书目录' },
    { name: 'chapter', type: 'string', required: true, description: '章号或 stem，如 v01-c002' } ] },
  { method: 'GET', route: 'handoff', description: '交接卡（出场/伏笔/关系变化/钩子/下一章前提），超长自动压缩并标注', params: [
    { name: 'path', type: 'string', required: true, description: '工作区绝对路径' }, { name: 'novel', type: 'string', description: '书目录' },
    { name: 'chapter', type: 'string', required: true, description: '章号或 stem' } ] },
  { method: 'GET', route: 'chapter', description: '章节全文（含章纲对照与 base_hash 基线）', params: [
    { name: 'path', type: 'string', required: true, description: '工作区绝对路径' }, { name: 'novel', type: 'string', description: '书目录' },
    { name: 'file', type: 'string', required: true, description: '章节文件名' } ] },
  { method: 'POST', route: 'chapter-save', description: '保存章节正文；base_hash 过期回 409；硬禁词章不影响保存（只在定稿时拦）', params: [
    { name: 'path', type: 'string', required: true, description: '工作区绝对路径' }, { name: 'novel', type: 'string', description: '书目录' },
    { name: 'file', type: 'string', required: true, description: '章节文件名' }, { name: 'body', type: 'string', required: true, description: '正文' },
    { name: 'base_hash', type: 'string', description: '打开时的原文指纹' }, { name: 'title', type: 'string', description: '可选，新标题' } ] },
  { method: 'POST', route: 'chapter-status', description: '流转章节状态；置 accepted 前做合规门禁（硬禁词命中回 422 COMPLIANCE_REJECT）', params: [
    { name: 'path', type: 'string', required: true, description: '工作区绝对路径' }, { name: 'novel', type: 'string', description: '书目录' },
    { name: 'file', type: 'string', required: true, description: '章节文件名' }, { name: 'status', type: 'string', required: true, description: 'pending | writing | review | accepted' } ] },
  { method: 'POST', route: 'file-save', description: '保存受管设定/账本文件；账本走台账防污染校验（只校验新增/改动条目），不过回 422 LEDGER_GUARD', params: [
    { name: 'path', type: 'string', required: true, description: '工作区绝对路径' }, { name: 'novel', type: 'string', description: '书目录' },
    { name: 'rel', type: 'string', required: true, description: 'novel 根内相对路径，如 relations.yml' }, { name: 'text', type: 'string', required: true, description: '文件全文' },
    { name: 'base_hash', type: 'string', description: '打开时的原文指纹' } ] },
  { method: 'POST', route: 'replace', description: '全书搜索替换；async:true 时转后台任务并立即返回 job', params: [
    { name: 'path', type: 'string', required: true, description: '工作区绝对路径' }, { name: 'novel', type: 'string', description: '书目录' },
    { name: 'find', type: 'string', required: true, description: '查找文本' }, { name: 'replace', type: 'string', required: true, description: '替换文本' },
    { name: 'file', type: 'string', description: '只改这一章' }, { name: 'async', type: 'boolean', description: 'true = 后台分段执行，用 job-status 查进度、job-pause/resume/cancel 控制' } ] },
  { method: 'GET', route: 'job-status', description: '长任务进度', params: [{ name: 'id', type: 'string', required: true, description: '任务 id（job-…）' }] },
  { method: 'POST', route: 'job-pause', description: '暂停长任务', params: [{ name: 'id', type: 'string', required: true, description: '任务 id' }] },
  { method: 'POST', route: 'job-resume', description: '恢复长任务', params: [{ name: 'id', type: 'string', required: true, description: '任务 id' }] },
  { method: 'POST', route: 'job-cancel', description: '取消长任务', params: [{ name: 'id', type: 'string', required: true, description: '任务 id' }] },
  { method: 'GET', route: 'perf-report', description: '性能报告：每路由调用数/成功率/分位耗时/慢请求/最近错误/缓存命中' },
  { method: 'GET', route: 'routes', description: '本清单（路由 + 参数说明）' },
  { method: 'GET', route: 'config-backup', description: '全量配置备份（JSON 附件：DSH home 插件文件 + 各书配置/设定/账本；不含正文与任何凭据）' },
  { method: 'POST', route: 'config-restore', description: '还原配置备份；目标先留 .bak-config-<时间戳>，路径不在当前 DSH home / 已登记工作区内的跳过', params: [
    { name: 'backup', type: 'object', required: true, description: 'config-backup 导出的备份包' } ] },
  { method: 'GET', route: 'book-info', description: '书目信息（书名 / 章数 / 文件数 / 体积 / 是否建过 git），删除前预览', params: [
    { name: 'path', type: 'string', required: true, description: '工作区绝对路径' }, { name: 'novel', type: 'string', required: true, description: '书目录' } ] },
  { method: 'POST', route: 'book-delete', description: '删除整本书：默认移入 <工作区>/.xiaoyu-book-trash/（可恢复）；mode:purge 彻底删除需 confirm_name 等于书目录名。书目录必须是工作区内的子目录（不能是工作区根本身）', params: [
    { name: 'path', type: 'string', required: true, description: '工作区绝对路径' }, { name: 'novel', type: 'string', required: true, description: '要删的书目录' },
    { name: 'mode', type: 'string', description: 'trash（默认）| purge' }, { name: 'confirm_name', type: 'string', description: 'purge 时必填：书目录名' } ] },
  { method: 'GET', route: 'book-trash', description: '工作区级回收站（整本书）列表', params: [{ name: 'path', type: 'string', required: true, description: '工作区绝对路径' }] },
  { method: 'POST', route: 'book-restore', description: '把回收站里的书放回原位置；原位置已有同名目录回 409 不覆盖', params: [
    { name: 'path', type: 'string', required: true, description: '工作区绝对路径' }, { name: 'id', type: 'string', required: true, description: '回收站条目 id' } ] },
  { method: 'POST', route: 'book-trash-purge', description: '彻底清掉回收站里的一本书（不可恢复），需 confirm:true', params: [
    { name: 'path', type: 'string', required: true, description: '工作区绝对路径' }, { name: 'id', type: 'string', required: true, description: '回收站条目 id' },
    { name: 'confirm', type: 'boolean', required: true, description: '必须为 true' } ] },
  { method: 'POST', route: 'client-heartbeat', description: '主面板（client.js）加载心跳：脚本加载 / 插件 apply / 入口挂载结果各报一次', params: [{ name: 'stage', type: 'string', required: true, description: 'script | apply' }] },
  { method: 'GET', route: 'client-diag', description: '主面板诊断：最近的心跳与提示（排查「主面板不可见」）' },
  { method: 'POST', route: 'fanqie-login-abort', description: '放弃番茄登录：关闭为登录拉起的浏览器与调试端口，清会话文件' },
  { method: 'POST', route: 'ai-rewrite-plan', description: '把体检里的一条问题变成可交给 AI 的定点重写指令（只读，不写盘）', params: [
    { name: 'path', type: 'string', required: true, description: '工作区绝对路径' }, { name: 'problem', type: 'object', required: true, description: '体检问题条目 { level, file, message }' } ] },
  { method: 'POST', route: 'ai-rewrite-apply', description: '受控回写 AI 改写稿：原文指纹不一致 409、位置漂移 409、超长 422、章节破坏 frontmatter 422；旧文先进回收站', params: [
    { name: 'path', type: 'string', required: true, description: '工作区绝对路径' }, { name: 'rel', type: 'string', required: true, description: '目标文件相对路径' },
    { name: 'base_hash', type: 'string', required: true, description: 'ai-rewrite-plan 返回的指纹' }, { name: 'start', type: 'number', required: true, description: '片段起始位置' },
    { name: 'snippet', type: 'string', required: true, description: '原文片段' }, { name: 'rewritten', type: 'string', required: true, description: '改写后的片段' } ] },
  { method: 'GET', route: 'resume', description: '断点续写：找出「下一件该做的事」（续写 / 审校 / 补账 / 写正文 / 出章纲 / 到期伏笔）' },
  { method: 'GET', route: 'character-state-view', description: '角色状态截至某章（按属性：伤势/位置/持有物…）；history=1 另给变化链；旧条目只写 note 也能读出属性', params: [
    { name: 'path', type: 'string', required: true, description: '工作区绝对路径' }, { name: 'chapter', type: 'string', description: '截至哪一章' }, { name: 'history', type: 'string', description: '1 = 另给变化链' } ] },
  { method: 'GET', route: 'catchphrase', description: '口头禅落实体检：角色卡写了 catchphrase 却最近几次出场都没说就报 warn' },
  { method: 'GET', route: 'lore-preview', description: '设定按需注入预览：按触发词与字数预算挑出相关角色卡 / 世界条目', params: [
    { name: 'path', type: 'string', required: true, description: '工作区绝对路径' }, { name: 'text', type: 'string', description: '扫描文本' }, { name: 'budget', type: 'number', description: '字数预算，默认 4000' } ] },
  { method: 'GET', route: 'update-check', description: '检查插件新版本', params: [{ name: 'fresh', type: 'string', description: '1 = 跳过缓存' }] },
  { method: 'POST', route: 'self-update', description: '自更新：下载 → 官方 git tree 完整性校验 → 备份 → 可回滚覆盖' },
]

/** 按方法 + 路由名查清单。 */
export function findRouteEntry(method, route) {
  return ROUTE_MANIFEST.find((e) => e.method === String(method ?? '').toUpperCase() && e.route === String(route ?? '')) ?? null
}
