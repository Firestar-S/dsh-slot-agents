function checkText(text, mode) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  const evidence = { mode, lineCount: lines.length, sum32: null, actual: null, expected: null, readOnly: true };
  const result = (verdict, code, message, line) => ({ verdict, errors: code ? [{ code, message, line }] : [], evidence });
  if (lines.length !== 5) return result('fail', 'FAIL_SHAPE', `Expected exactly 5 lines, received ${lines.length}`, lines.length > 5 ? 6 : lines.length + 1);
  for (let i = 0; i < lines.length; i++) {
    if (!/^[0-9A-Fa-f]{8}$/.test(lines[i])) return result('error', 'ERROR_LINE_FORMAT', `Line ${i + 1} must contain exactly 8 hexadecimal digits without a 0x prefix`, i + 1);
  }
  const values = lines.map(line => BigInt(`0x${line}`));
  const sum = values.slice(0, 4).reduce((total, value) => (total + value) & 0xFFFFFFFFn, 0n);
  const expected = mode === 'sum' ? sum : (~sum) & 0xFFFFFFFFn;
  const hex = value => `0x${value.toString(16).toUpperCase().padStart(8, '0')}`;
  evidence.sum32 = hex(sum); evidence.actual = hex(values[4]); evidence.expected = hex(expected);
  return values[4] === expected ? result('pass') : result('fail', mode === 'sum' ? 'FAIL_SUM' : 'FAIL_INVERSE', `Stored value ${evidence.actual} does not match ${evidence.expected}`, 5);
}
let input = '';
for await (const chunk of process.stdin) input += chunk;
const args = JSON.parse(input);
if (!args || typeof args.text !== 'string' || Object.keys(args).some(key => key !== 'text')) throw new Error('Expected JSON object with text only');
process.stdout.write(JSON.stringify(checkText(args.text, "inverse-sum")) + '\n');
