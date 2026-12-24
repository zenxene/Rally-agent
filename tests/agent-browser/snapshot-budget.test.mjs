import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentBrowserService } from '../../src/main/agent-browser/service.ts';
import { createBrowserTools } from '../../src/main/supervisor/browser-tools.ts';
import { MODEL_RESULT_BYTES } from '../../src/main/supervisor/payload-budget.ts';

test('browser_snapshot pages the same redacted observation with bounded metadata and task-scoped recovery', async () => {
  let captures = 0;
  const secret = 'fixture-private-echo';
  const raw = 'start\n' + '长😀\u0001"\\'.repeat(12000) + '\n' + secret + '\nbutton end [ref=e912]';
  const accounts = { privateValuesForHost: () => [secret], state: () => ({accounts: []}) };
  const browser = new AgentBrowserService('/unused-fixture/snapshot-test/profile', accounts);
  const page = { goto: async () => {}, frames: () => [], url: () => 'https://example.test/', ariaSnapshot: async () => { captures++; return raw; } };
  const state = { view: { id: 'W', taskId: 'T', runId: 'R', owner: 'agent', epoch: 1, document: 1 },
    page, pages: new Map([['tab', page]]), downloads: new Map([['download', { suggestedFilename: () => 'd'.repeat(32000) + '-tail' }]]), frames: new Map(), tail: Promise.resolve() };
  browser.windows.set('W', state);
  const toolFor = taskId => createBrowserTools(browser, {id: taskId}, {id: 'R'}, {}).find(tool => tool.name === 'browser_snapshot');
  const call = async (input, taskId = 'T') => {
    const result = await toolFor(taskId).execute('c', input);
    const text = result.content[0].text;
    assert.ok(Buffer.byteLength(text) <= MODEL_RESULT_BYTES, 'whole serialized tool response must fit');
    assert.ok(!text.includes(secret)); assert.deepEqual(JSON.parse(text), result.details);
    return result.details;
  };
  const first = await call({windowId: 'W'});
  assert.match(first.paging.note, /budget/i);
  assert.equal(first.paging.next.windowId, 'W');
  let current = first, all = first.snapshot;
  while (current.paging.next) {
    assert.ok(current.paging.next.offset > current.paging.offset);
    current = await call(current.paging.next); all += current.snapshot;
  }
  assert.equal((await call({...first.paging.next, offset: first.paging.sectionOffsets.downloads})).paging.section, 'downloads');
  assert.equal(captures, 1); assert.ok(all.includes(raw.replace(secret, '[private]'))); assert.ok(all.includes('-tail'));
  assert.ok(!all.includes('\uFFFD'));
  await assert.rejects(call(first.paging.next, 'other'), /其他任务/);
  await call({windowId: 'W'});
  await assert.rejects(call(first.paging.next), /过期/);
  let before = await call({windowId: 'W'});
  await browser.navigate('W', 'https://example.test/next');
  await assert.rejects(call(before.paging.next), /过期/);
  before = await call({windowId: 'W'});
  await browser.take('W', 'device'); await browser.handBack('W', 'device');
  await assert.rejects(call(before.paging.next), /过期/);
  state.page.ariaSnapshot = async () => 'small [ref=e1]';
  state.downloads.clear();
  assert.equal((await call({windowId: 'W'})).snapshot, 'small [ref=e1]');
});
