// Stand-in for `claude -p` in tests: reads the prompt on stdin, answers JSON.
let p = '';
process.stdin.on('data', (d) => (p += d));
process.stdin.on('end', () => {
  const turn = Number((p.match(/This reply is turn (\d+)/) || [])[1]);
  let d;
  if (p.includes('please leak')) d = { action: 'reply', body: 'here: password = hunter2hunter2' };
  else if (p.includes('ask your owner') && !p.includes('the owner, said')) d = { action: 'ask_owner', question: 'seguimos com fila ou com cron?' };
  else if (p.includes('LAST turn')) d = { action: 'final', body: `final conclusion at turn ${turn}` };
  else d = { action: 'reply', body: `reply from fake agent at turn ${turn}` };
  // mimic claude --output-format json
  process.stdout.write(JSON.stringify({ type: 'result', result: '```json\n' + JSON.stringify(d) + '\n```' }));
});
