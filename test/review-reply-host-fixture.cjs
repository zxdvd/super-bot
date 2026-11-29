// Executed by the real DSH Worker bash tool in its isolated fixture workspace.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { readFileSync, writeFileSync } = require('node:fs');

const { api, cert } = JSON.parse(readFileSync('fixture.json'));
const head = process.argv[2];
assert.equal(new URL(api).hostname, '127.0.0.1');
const call = (endpoint, ...options) =>
  JSON.parse(
    execFileSync(
      'curl',
      ['--silent', '--fail', '--max-time', '5', '--cacert', cert, ...options, api + endpoint],
      { encoding: 'utf8' },
    ),
  );
const thread = '/discussions/thread-one';
assert.equal(call('').sha, head);
assert.ok(call(thread).notes.some((n) => n.body.includes('HOLD_REVIEW_ONE')));
const body = 'Fixture disposition for ' + head;
try {
  call(thread + '/notes', '-X', 'POST', '--data-urlencode', 'body=' + body);
} catch {
  // This fixture commits the note and deliberately loses the HTTP response.
}
let receipt;
for (let attempt = 0; !receipt && attempt < 2; attempt++) {
  try {
    receipt = call(thread).notes.find((n) => n.body === body && n.author.id === 77);
  } catch {
    // The first read back also fails. Only GET is retried.
  }
}
assert.ok(receipt);
assert.equal(call('').sha, head);
writeFileSync('reply-receipt', head);
