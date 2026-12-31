import { h } from './react.js';
import { OrganizationTree } from './workbench.js';
import { Empty } from './overview.js';

/** Instance grouping card; the parent owns per-instance rendering and actions. */
export function InstancePanel({ card, activeInstances, visibleSessions, instances, renderInstance, openSession, onRenameMember }) {
  return card({ icon: 'network', title: '实例分组', sub: '双击成员卡打开对应会话。仅关联休眠或归档工作的空闲组可自动退役，无需逐条确认；已退役组在末尾折叠。',
    right: h('span', { className: 'sa-muted' }, `${activeInstances.length} 个活动实例 · ${visibleSessions.length} 个成员会话`),
    children: h('div', null,
      OrganizationTree({ instances, sessions: visibleSessions, renderInstance, openSession, onRenameMember }),
      instances.length ? null : Empty({ icon: 'network', title: '还没有实例', children: '让 Coordinator 创建实例；工作台只做监控与人类确认。' })) });
}
