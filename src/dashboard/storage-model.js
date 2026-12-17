export function storageSize(bytes) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let i = 0;
  while (bytes >= 1024 && i < units.length - 1) { bytes /= 1024; i++; }
  return `${Number(bytes.toFixed(2))} ${units[i]}`;
}

export async function requestStorage(request, rootId, action, preview, host = globalThis.window) {
  if (action === 'stats') return request(`/storage-stats?rootId=${encodeURIComponent(rootId)}`);
  if (action === 'verify') return request('/storage-verify', { rootId });
  if (!['clean', 'migrate'].includes(action) || !preview?.fingerprint) throw new Error('请先刷新存储预览');
  if (action === 'clean' && !preview.unusedFiles) throw new Error('没有可清理的无引用内容');
  if (typeof host?.confirm !== 'function') throw new Error('此操作需要人工确认对话框');
  const prompt = action === 'clean'
    ? `确认永久删除 ${preview.unusedFiles} 个无引用内容文件（${storageSize(preview.unusedBytes)}）？不会删除历史快照或仍被引用的内容。`
    : `确认迁移此会话的历史快照（${preview.revisions} 个版本）？将改写存储格式，建议先备份。迁移后旧版插件可能无法读取。`;
  if (host.confirm(`根会话：${rootId}\n${prompt}`) !== true) return null;
  return request(`/storage-${action}`, { rootId, confirm: action, expectedHash: preview.fingerprint });
}
