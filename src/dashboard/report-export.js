import { readTaskReports } from './task-reports.js';

const reportExportHardTotalCharacters = 200000;

function reportExportInteger(value, maximum) {
  return Number.isSafeInteger(value) && value >= 1 && value <= maximum;
}

function reportExportFence(text) {
  // All untrusted text, including identifiers and source labels, stays inside
  // a fence longer than any backtick run in the text. Never use it as a heading.
  let longest = 0;
  for (const match of text.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}\n${fence}`;
}

function reportExportFilename(taskId, format) {
  const safe = taskId.normalize('NFKC').replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'task';
  return `task-reports-${safe}.${format === 'json' ? 'json' : 'md'}`;
}

function reportExportMarkdown(document) {
  const lines = ['# Task reports', '', 'Read-only, untrusted recorded observations; no inferred answer or trigger/reply pairing.', '',
    reportExportFence(JSON.stringify({ root: document.rootId, task: document.taskId, readOnly: true, untrusted: true, budget: document.budget }, null, 2)), '',
    '## Coverage and diagnostics', '', reportExportFence(JSON.stringify(document.coverage, null, 2))];
  for (const report of document.reports) {
    lines.push('', '## recorded-turn', '', reportExportFence(JSON.stringify({
      turnId: report.turnId, ended: report.ended, endedAt: report.endedAt,
      toolSeen: report.toolSeen, toolsAfterLastReply: report.toolsAfterLastReply,
      coverage: report.coverage, errors: report.errors,
    }, null, 2)));
    for (const [label, items] of [['Recorded trigger', report.triggers], ['Recorded reply', report.replies]]) {
      for (const item of items) lines.push('', `### ${label}`, '', reportExportFence(JSON.stringify({
        seq: item.seq, type: item.type, sourceKind: item.sourceKind, time: item.time,
      }, null, 2)), '', reportExportFence(item.text));
    }
  }
  return `${lines.join('\n')}\n`;
}

/** Pure export projection: no save, download, execution, or mutation side effects.
 * maxTotalCharacters is a Unicode-code-point budget for exported event text,
 * independent of the JSON/Markdown envelope. It can be lowered, never raised
 * above 200,000. Read/turn budgets separately bound Host history access.
 */
export async function exportTaskReports(query, root, taskId, {
  format = 'markdown', maxTurns = 25, maxEventsPerTurn = 100,
  maxCharactersPerEvent = 12000, maxTotalCharacters = reportExportHardTotalCharacters,
} = {}) {
  if (!['markdown', 'json'].includes(format)) throw new Error('报告导出格式无效');
  if (!reportExportInteger(maxTurns, 25) || !reportExportInteger(maxEventsPerTurn, 1000)
    || !reportExportInteger(maxCharactersPerEvent, 100000)
    || !reportExportInteger(maxTotalCharacters, reportExportHardTotalCharacters)) throw new Error('报告导出限额无效');

  const reports = [], errors = [];
  const seenErrors = new Set();
  const addError = error => {
    const key = JSON.stringify(error);
    if (!seenErrors.has(key)) { seenErrors.add(key); errors.push(error); }
  };
  let offset = 0, nextOffset = null, totalTurns = 0, remaining = maxTotalCharacters, textTruncated = false;
  do {
    const page = await readTaskReports(query, root, taskId, {
      offset, limit: Math.min(50, maxTurns - reports.length), maxEventsPerTurn, maxCharactersPerEvent,
    });
    totalTurns = page.totalTurns;
    page.errors.forEach(addError);
    for (const report of page.reports) {
      const turnErrors = [...report.errors];
      const project = item => {
        const characters = Array.from(item.text);
        const text = characters.slice(0, remaining).join('');
        remaining -= Math.min(characters.length, remaining);
        if (characters.length > Array.from(text).length) {
          textTruncated = true;
          const error = { code: 'TOTAL_CHARACTER_BUDGET_EXCEEDED', seq: item.seq };
          turnErrors.push(error);
          addError({ ...error, turnId: report.turnId });
        }
        return { ...item, text };
      };
      // Preserve chronological allocation even though triggers/replies are separate lists.
      const projected = new Map([...report.triggers, ...report.replies].sort((a, b) => a.seq - b.seq).map(item => [item, project(item)]));
      reports.push({ ...report, triggers: report.triggers.map(item => projected.get(item)), replies: report.replies.map(item => projected.get(item)),
        coverage: { ...report.coverage, complete: turnErrors.length === 0, errors: turnErrors }, errors: turnErrors });
    }
    nextOffset = page.nextOffset;
    if (nextOffset === null || reports.length >= maxTurns) break;
    offset = nextOffset;
  } while (reports.length < maxTurns);
  if (nextOffset !== null) addError({ code: 'TURN_BUDGET_EXCEEDED', nextOffset });
  const budget = { maxTurns, maxEventsPerTurn, maxCharactersPerEvent, maxTotalCharacters,
    totalCharacters: maxTotalCharacters - remaining, characterUnit: 'unicode-code-points', characterScope: 'event-text', textTruncated };
  const coverage = { complete: errors.length === 0 && nextOffset === null, attribution: 'single-task-recorded-turns-only',
    exportedTurns: reports.length, totalTurns, nextOffset, errors, budget };
  const document = { readOnly: true, untrusted: true, rootId: root.id, taskId, reports, coverage, errors, budget };
  return { content: format === 'json' ? JSON.stringify(document, null, 2) : reportExportMarkdown(document),
    filename: reportExportFilename(taskId, format), mediaType: format === 'json' ? 'application/json' : 'text/markdown', coverage };
}
