// Bot terminals are REAL Herdr agents since the terminal-native rework:
// a Bot owns a space, a topic owns a tab, and the agent runs in that tab.
// The Agents panel therefore shows them like any other agent.

export function filterNonBotAgents(agentList = []) {
  return agentList || [];
}
