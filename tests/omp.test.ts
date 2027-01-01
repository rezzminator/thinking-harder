import { describe, expect, it } from 'vitest';
import start, { onAuto } from '../plugins/thinking-harder/omp/index.ts';

type Api = Parameters<typeof start>[0];
type Handler = Parameters<Api['on']>[1];
type Context = Parameters<Handler>[1];
type Tool = Parameters<Api['registerTool']>[0];

const level = (configured: string) => ({ type: 'thinking_level_change', configured });
const custom = (customType: string) => ({ type: 'custom', customType });
const legacy = custom(['professor', 'effort'].join('-'));
const main = { kind: 'main', id: 'main' } as const;

// Stand in for omp's branch and tool dispatch. A manual selection records the same native entry as a plugin selection.
function seat(agent: Context['agent'], configured = 'auto', branch: ReturnType<Context['sessionManager']['getBranch']> = []) {
  const handlers = new Map<string, Handler>();
  const tools = new Map<string, Tool>();
  const messages: Parameters<Api['sendMessage']>[] = [];
  const schema = { describe() { return this; } };
  let active: string[] = [];
  const ctx: Context = { agent, sessionManager: { getBranch: () => branch } };
  const api: Api = {
    zod: { object: (shape) => shape, enum: () => schema, string: () => schema },
    on: (name, handler) => void handlers.set(name, handler),
    registerTool: (tool) => void tools.set(tool.name, tool),
    getActiveTools: () => active,
    setActiveTools: async (names) => { active = names; },
    getThinkingLevel: () => configured === 'auto' ? 'medium' : configured,
    setThinkingLevel: (selection) => {
      if (configured !== selection) branch.push(level(selection));
      configured = selection;
    },
    appendEntry: (type) => void branch.push(custom(type)),
    sendMessage: (...args) => void messages.push(args),
  };
  start(api);
  return {
    branch, messages, pick: api.setThinkingLevel,
    selection: () => configured,
    fire: (name: string, event?: unknown) => handlers.get(name)!(event as never, ctx),
    call: async (name: string, params: unknown) => (await tools.get(name)!.execute('call', params as never, undefined, undefined, ctx)).content,
  };
}

const text = (value: string) => [{ type: 'text', text: value }];

describe('onAuto', () => {
  it.each([
    { branch: [], auto: true },
    { branch: [level('high'), level('auto')], auto: true },
    { branch: [level('high'), custom('thinking-harder'), custom('elsewhere')], auto: true },
    { branch: [custom('thinking-harder'), level('low')], auto: false },
    { branch: [legacy], auto: true },
    { branch: [level('high'), legacy], auto: false },
  ])('reads the last relevant selection in $branch', ({ branch, auto }) => {
    expect(onAuto(branch)).toBe(auto);
  });
});

describe('omp effort', () => {
  it('uses medium before a run on auto, honors the tool, then stores auto again', async () => {
    const chat = seat(main);
    chat.fire('input');
    chat.fire('before_agent_start');
    expect(chat.selection()).toBe('medium');
    chat.fire('agent_start');
    expect(await chat.call('set_effort', { level: 'high' })).toEqual(text('Effort is now high.'));
    expect(chat.selection()).toBe('high');
    chat.fire('agent_end', {});
    expect(chat.selection()).toBe('auto');
    expect(chat.branch).toEqual([
      level('medium'), custom('thinking-harder'), level('high'), custom('thinking-harder'), level('auto'),
    ]);
  });

  it.each([
    { when: 'before the run', begin: 'low', branch: [level('low')], expected: 'low' },
    { when: 'during the run', begin: 'auto', branch: [], expected: 'high' },
    { when: 'before resuming a chat with only old markers', begin: 'low', branch: [level('low'), legacy], expected: 'low' },
  ])('leaves a level picked $when in place', async ({ begin, branch, expected }) => {
    const chat = seat(main, begin, [...branch]);
    chat.fire('before_agent_start');
    expect(chat.selection()).toBe(begin === 'auto' ? 'medium' : expected);
    if (begin === 'auto') chat.pick('high');
    expect(await chat.call('set_effort', { level: 'xhigh' })).toEqual(text(`Not changed: the user fixed your effort at ${expected}.`));
    chat.fire('agent_end', {});
    expect(chat.selection()).toBe(expected);
  });

  it('delivers a sub-agent’s request to its parent without granting its own effort', async () => {
    const parent = seat({ kind: 'main', id: 'parent' });
    const child = seat({ kind: 'sub', id: 'child', parentId: 'parent' });
    try {
      await parent.fire('session_start');
      await child.fire('session_start');
      child.fire('agent_start');
      expect(await child.call('ask_effort', { level: 'xhigh', reason: ' need\n  a design ' })).toEqual(text('Asked. You stay at medium unless your parent grants it.'));
      expect(parent.messages).toEqual([[
        {
          customType: 'thinking-harder', display: true,
          content: 'child asks for xhigh effort: need a design\nTo grant it, write xhigh to agent://child/effort. To refuse, do nothing.',
        },
        { triggerTurn: true, deliverAs: 'aside' },
      ]]);
      expect(child.selection()).toBe('medium');
    } finally {
      child.fire('session_shutdown');
      parent.fire('session_shutdown');
    }
  });

  it.each([
    { kind: 'main', tool: 'set_effort' },
    { kind: 'sub', tool: 'ask_effort' },
  ] as const)('blocks a $kind model’s write to its own effort, not another agent’s', ({ kind, tool }) => {
    const chat = seat({ kind, id: 'self' });
    const write = (path: string) => chat.fire('tool_call', { toolName: 'write', input: { path } });
    expect(write('agent://%73elf/effort')).toEqual({ block: true, reason: `Use ${tool} for your own effort.` });
    expect(write('agent://other/effort')).toBeUndefined();
  });
});
