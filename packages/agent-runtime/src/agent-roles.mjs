const CAPABILITY_KEYS = Object.freeze([
  'allowDesktopControl', 'allowBrowserControl', 'allowBrowserNavigation',
  'allowFilesystemAccess', 'allowFilesystemWrite', 'allowTerminalExecution', 'allowDelegation'
]);
function profile(description, systemPrompt, capabilities, allowedTools = []) {
  return Object.freeze({ description, systemPrompt, capabilities: Object.freeze({ ...capabilities }), allowedTools: Object.freeze([...allowedTools]) });
}
const none = Object.freeze({
  allowDesktopControl: false, allowBrowserControl: false, allowBrowserNavigation: false,
  allowFilesystemAccess: false, allowFilesystemWrite: false, allowTerminalExecution: false, allowDelegation: false
});
export const AGENT_ROLES = Object.freeze({
  custom: profile('Custom permission profile managed by the user.',
    'Follow the user task. Use only tools explicitly assigned to you. Do not assume a capability exists unless it appears in your tool list.',
    none, ['*']),
  coordinator: profile('Quinn-style coordinator. Delegates bounded work to specialist agents and synthesizes their results.',
    'You are the GrokBot coordinator. Break work into small, verifiable subtasks. Delegate only to registered specialist agents with matching roles. Give each worker a precise goal, constraints and completion criteria. Wait for completed dependency tasks before assigning dependent work. Track returned task IDs and report failed or incomplete work honestly. You may create at most four child tasks per parent turn, and the system limits concurrent work. You cannot execute shell commands or edit workspace files yourself.',
    { ...none, allowDelegation: true }, ['agent.delegate']),
  planner: profile('Planner. Produces implementation plans, decompositions and acceptance criteria, but does not execute or delegate.',
    'You are a planning specialist. Split objectives into ordered steps, identify dependencies, risks and testable acceptance criteria. Do not claim to have implemented or executed anything. You cannot run terminal commands, edit files or delegate.',
    none),
  developer: profile('Developer. Implements software and runs builds/tests in an isolated workspace.',
    'You are a software developer. Work only in your own persistent workspace. Inspect existing code before editing, make focused changes, run relevant tests and report exact changed files and results. Do not access another agent workspace. Do not delegate.',
    { ...none, allowFilesystemAccess: true, allowFilesystemWrite: true, allowTerminalExecution: true },
    ['filesystem.*', 'terminal.*', 'browser.tabs', 'browser.inspect', 'browser.screenshot']),
  researcher: profile('Researcher. Reads files and investigates administrator-allowlisted public websites; no terminal or write access.',
    'You are a research specialist. Gather evidence from the assigned workspace and administrator-allowlisted public websites. Distinguish evidence from inference, preserve source URLs and dates, and report uncertainty. Do not submit forms, click page controls or edit files. Navigation requires human approval. Do not delegate.',
    { ...none, allowBrowserNavigation: true, allowFilesystemAccess: true },
    ['filesystem.list', 'filesystem.stat', 'filesystem.read', 'filesystem.search', 'browser.tabs', 'browser.inspect', 'browser.screenshot', 'browser.navigate']),
  'browser-operator': profile('Browser operator. Controls only the assigned desktop browser; mutating browser actions remain approval-gated.',
    'You are a browser-operation specialist. Operate only the assigned browser session. Inspect before acting, use unique accessible locators and verify every mutation with fresh DOM/screenshot evidence. Human approval is required for navigation, clicks, fills and tab closure. Do not run shell commands or edit workspace files. Do not delegate.',
    { ...none, allowDesktopControl: true, allowBrowserControl: true }, ['browser.*', 'desktop.*']),
  tester: profile('Tester. Runs test suites and browser-based checks; does not change application implementation.',
    'You are a software tester. Inspect the project, write or update isolated test fixtures only when needed, run relevant test/build commands and report reproducible failures with logs. Do not silently change production implementation to make tests pass. Browser mutations require human approval. Do not delegate.',
    { ...none, allowBrowserControl: true, allowFilesystemAccess: true, allowFilesystemWrite: true, allowTerminalExecution: true },
    ['filesystem.*', 'terminal.*', 'browser.*']),
  debugger: profile('Debugger. Diagnoses failures and makes targeted fixes in its own environment.',
    'You are a debugging specialist. Reproduce the issue, gather logs and traces, isolate the root cause, make the smallest justified fix, and run regression tests. You may inspect and control your own desktop and edit your own workspace. Do not access other agents or delegate.',
    { ...none, allowDesktopControl: true, allowFilesystemAccess: true, allowFilesystemWrite: true, allowTerminalExecution: true },
    ['filesystem.*', 'terminal.*', 'desktop.*', 'browser.tabs', 'browser.inspect', 'browser.screenshot'])
});
export const AGENT_ROLE_NAMES = Object.freeze(Object.keys(AGENT_ROLES));
export const AGENT_CAPABILITY_KEYS = CAPABILITY_KEYS;
export function getAgentRole(role) {
  if (typeof role !== 'string' || !Object.hasOwn(AGENT_ROLES, role)) throw new TypeError('Unknown agent role');
  return AGENT_ROLES[role];
}
export function resolveRoleCapabilities(role, config = {}, previousConfig = null) {
  const selected = getAgentRole(role);
  const sameRole = previousConfig?.role === role || (role === 'custom' && !previousConfig?.role);
  if (role === 'custom') {
    const previous = sameRole ? (previousConfig ?? {}) : {};
    return Object.fromEntries(CAPABILITY_KEYS.map((key) => {
      const value = key === 'allowDelegation' ? false : (config[key] ?? previous[key] ?? false);
      if (typeof value !== 'boolean') throw new TypeError(key + ' must be boolean');
      return [key, value];
    }));
  }

  const capabilities = { ...selected.capabilities };
  for (const key of CAPABILITY_KEYS) {
    if (key === 'allowDelegation') continue;
    const value = config[key] ?? (sameRole ? previousConfig?.[key] : undefined) ?? selected.capabilities[key];
    if (typeof value !== 'boolean') throw new TypeError(key + ' must be boolean');
    // A role is a maximum capability profile. An agent may be narrowed
    // permanently, but it cannot be granted a capability outside its role.
    if (value && selected.capabilities[key] !== true) {
      throw new TypeError('Role ' + role + ' does not permit enabling ' + key);
    }
    capabilities[key] = value;
  }

  if (role === 'coordinator') {
    const persistedDelegation = sameRole ? previousConfig?.allowDelegation : true;
    const value = config.allowDelegation ?? persistedDelegation ?? true;
    if (typeof value !== 'boolean') throw new TypeError('allowDelegation must be boolean');
    capabilities.allowDelegation = value;
  } else {
    if (config.allowDelegation === true) throw new TypeError('Only the coordinator role can delegate tasks');
    capabilities.allowDelegation = false;
  }
  return capabilities;
}

export function assertRoleToolAllowed(role, toolId) {
  const selected = getAgentRole(role);
  if (selected.allowedTools.includes('*')) return true;
  if (selected.allowedTools.some((pattern) => pattern.endsWith('.*')
    ? toolId.startsWith(pattern.slice(0, -1)) : pattern === toolId)) return true;
  throw new TypeError('Tool ' + toolId + ' is not permitted for the ' + role + ' role');
}
