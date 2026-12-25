// Filter background `herdr.bot` terminals out of the Agents sidebar panel.

export function filterNonBotAgents(agentList = [], terminalList = [], botSpaces = null) {
  const botAddrs = new Set(
    (terminalList || [])
      .filter((t) => Boolean(t?.labels?.["herdr.bot"]))
      .map((t) => t.address),
  );
  const hiddenSpaceIds = new Set(
    botSpaces && typeof botSpaces === "object" ? Object.values(botSpaces) : [],
  );
  return (agentList || []).filter(
    (a) =>
      !botAddrs.has(a.address) &&
      a.space_name !== "__herdr_bots__" &&
      !hiddenSpaceIds.has(a.space),
  );
}
