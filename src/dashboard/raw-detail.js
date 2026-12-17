import { h } from './react.js';

/** Read-only raw response/detail fold; pagination stays controlled by the parent. */
export function RawDetail({ detail, pageRequest, read, busy, button, json, card }) {
  if (!detail) return null;
  return h('details', { className: 'sa-raw-fold', ...(pageRequest ? { open: true } : {}) },
    h('summary', null, pageRequest ? `详细信息 · ${pageRequest.operation === 'call' ? '调用输出与证据' : pageRequest.operation === 'instance' ? '实例定义' : '只读数据'}` : '最近一次操作返回详情'),
    card({ icon: 'doc', title: '详情', id: '原生模块详情', children: detail.page
      ? h('div', null, h('pre', { className: 'sa-code' }, detail.page.content),
        h('div', { className: 'sa-pager' },
          button('上一页', () => read(pageRequest.operation, pageRequest.args, Math.max(0, detail.page.offset - 4000)), busy || detail.page.offset === 0, 'sm'),
          h('span', { className: 'sa-muted' }, `字符位置：${detail.page.offset} / ${detail.page.total}`),
          button('下一页', () => read(pageRequest.operation, pageRequest.args, detail.page.nextOffset), busy || detail.page.nextOffset === null, 'sm')))
      : json(detail) }));
}
