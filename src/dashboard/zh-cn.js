// Translate display labels only. Keep protocol values, identifiers and unknown
// diagnostic data intact (including when a newer server adds an enum value).
const saZhLabel = (labels, value) => value == null || value === '' ? '未知' : Object.hasOwn(labels, value) ? labels[value] : String(value);

export const saStatusLabel = value => saZhLabel({
  all: '全部', done: '已完成', active: '活动中', archived: '已归档', creating: '编制中', idle: '空闲', busy: '忙碌', retired: '已退役',
  queued: '排队中', running: '运行中', validating: '审阅中', paused: '已暂停', 'waiting-request': '等待请求答复',
  succeeded: '成功', failed: '失败', cancelled: '已取消', 'cancel-requested': '已请求取消', indeterminate: '结果不确定',
  pending: '待处理', accepted: '已接受', rejected: '已拒绝', none: '无',
  open: '待处理', closed: '已关闭', resolved: '已处理', expired: '已过期',
  sent: '已发出', unconfirmed: '未确认', acknowledged: '已确认接收', confirmed: '已确认', prepared: '待发送', delivered: '已投递',
  abandoned: '已放弃', unknown: '未知', enabled: '已启用', disabled: '已禁用', ready: '就绪',
}, value);

export const saSessionStateLabel = value => saZhLabel({
  working: '执行中', draining: '收敛中', queued: '待接收', ready: '可接单',
  blocked: '已阻塞', offline: '已离线', unknown: '未知',
}, value);

export const saInstanceStatusLabel = value => saZhLabel({
  creating: '编制中', idle: '空闲', busy: '占用中', retired: '已退役',
}, value);

// Roles are protocol vocabulary: keep the original English names instead of
// inventing localized job titles that suggest different authority.
export const saRoleLabel = value => value == null || value === '' ? '未知' : String(value);

export const saDeliveryPurposeLabel = value => saZhLabel({
  delivery: '投递', call: '调用', execute: '执行', review: '审阅', provision: '编制', query: '查询', request: '请求', response: '回应',
  'clerk-failed': 'Clerk 查询失败', 'clerk-result': 'Clerk 查询结果', 'instance-failed': '实例创建失败', 'instance-ready': '实例就绪',
  'provision-failed': '编制失败', 'module-result': '模块结果', 'call-stalled': '调用停滞提醒', 'context-pressure': '上下文压力提醒',
}, value ?? 'delivery');

export const saPauseReasonLabel = value => {
  const localized = saZhLabel({
    'Disabled by user': '用户已禁用',
    'Unconfirmed in-flight module work': '已发出的模块工作尚未确认',
    'Unconfirmed in-flight module work; explicit recovery required': '已发出的模块工作尚未确认，需要手动恢复',
    'Role turn ended without verified handoff': '角色回合已结束，但没有经过验证的交接',
  }, value);
  if (localized !== value || typeof value !== 'string') return localized;
  return value
    .replace(/^Module lifecycle error: /, '模块生命周期错误：')
    .replace(/^Call result committed; lifecycle reconciliation required: /, '调用结果已提交，需要核对生命周期记录：')
    .replace(/^(\w+) Host error: /, (_, role) => `${saRoleLabel(role)} 的宿主错误：`)
    .replace(/^(\w+) did not submit a typed handoff$/, (_, role) => `${saRoleLabel(role)} 未提交类型化交接`);
};

// Localize the dashboard's known route errors without changing the HTTP API or
// hiding diagnostic text returned by the runtime or third-party providers.
export const saApiErrorLabel = (status, message) => {
  const known = {
    'Authentication required': '需要登录后才能访问 Slot Agents',
    'Authentication unavailable': '身份验证服务不可用',
    'Unauthorized or forbidden': '尚未登录或没有访问权限',
    'Request body too large': '请求内容超出大小限制',
    'Body must be an object': '请求正文必须是 JSON 对象',
    'Root Coordinator is not live': '根会话的 Coordinator 未运行',
    'Invalid page offset/limit': '分页位置或大小无效',
    'rootId required': '需要根会话 ID',
    'Only Coordinator management actions are exposed': '此接口仅支持 Coordinator 的管理操作',
    'Unauthorized or stale Coordinator action': 'Coordinator 操作未授权或已过期',
    'Method not allowed': '请求方法不受支持',
    'Expected application/json': '请求正文必须使用 application/json',
    'Unknown request field': '请求包含未知字段',
    'Exact live root session required': '需要指定正在运行的根会话',
    'Module initialization unavailable': '模块初始化不可用',
    'Native module root is not loaded; legacy sessions require a new session': '原生模块根会话尚未加载；旧版会话需改用新会话',
    'Export format must be markdown or json': '仅支持 Markdown 或 JSON 导出',
    'taskId required': '需要任务 ID',
    'Exact task preview fingerprint required': '需要精确的任务预览指纹',
    'Safe reusable id required': '需要合法的可复用模块 ID',
    'Explicit safe reusable id required': '请提供合法的可复用模块 ID',
    'Instance alias required': '需要实例别名',
    'instanceId required': '需要实例 ID',
    'title must be a string': '标题必须为字符串',
    'Exact draft and content hash required': '需要指定草稿及其精确内容哈希',
    'Wait for the Coordinator turn to finish before publication': '请等待 Coordinator 结束当前回合后再发布',
    'Unknown asset kind': '未知的资产类别',
    'Exact asset id required': '需要精确的资产 ID',
    'Unknown operation': '未知的操作',
    'Unknown task or call in this root': '当前根会话中没有此任务或调用',
    'Editor document must be an object': '编排文档必须是 JSON 对象',
    'Only root-owned drafts can be edited': '只能编辑当前根会话拥有的草稿',
    'Only module drafts have a composition canvas': '仅模块草稿支持编排画布',
    'Exact live human root required': '需要指定由真人操作且正在运行的根会话',
  };
  return typeof message === 'string' && message ? saZhLabel(known, message) : `请求失败（HTTP ${status}）`;
};

export const saAssetKindLabel = value => saZhLabel({ modules: '模块', skills: '技能', documents: '文档', tools: '独立工具包' }, value);
export const saPermissionLabel = value => saZhLabel({ 'read-only': '只读', 'workspace-write': '工作区可写', 'danger-full-access': '完全访问' }, value);
export const saPortTypeLabel = value => saZhLabel({
  string: '字符串', text: '文本', number: '数字', integer: '整数', boolean: '布尔值', object: '对象', array: '数组',
  enum: '枚举', json: 'JSON', document: '文档', skill: '技能', artifact: '产物', agent: '代理', module: '模块', opaque: '不透明类型',
}, value);
