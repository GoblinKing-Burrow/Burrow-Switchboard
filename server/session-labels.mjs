// Use the transport's existing mapping, never a list of private Core sessions.
export function sessionLabels({ connections = [] }) {
  const labels = [];
  for (const connection of connections) {
    const discord = connection.transportType === 'discord';
    const mappings = connection.mappings || [];
    const routes = discord ? mappings : mappings.flatMap(route => {
      const root = `${route.chatId}:${route.topicId ?? 'root'}`;
      const result = [{ ...route, sessionId: route.sessions?.[root]?.sessionId || route.sessionId }];
      if (route.topicId != null || route.chatType === 'direct') return result;
      for (const [key,binding] of Object.entries(route.sessions || {})) {
        const [chat,topic] = key.split(':');
        if (!binding?.sessionId || chat !== String(route.chatId) || !topic || topic === 'root') continue;
        if (mappings.some(r => String(r.chatId) === chat && String(r.topicId) === topic)) continue;
        result.push({...route, topicId:topic, topicName:null, sessionId:binding.sessionId});
      }
      return result;
    });
    for (const route of routes) {
      const title = route.chatTitle?.trim();
      if (!route.agentId || !title) continue;
      const topic = !discord && route.topicId != null ? route.topicName?.trim() || String(route.topicId) : '';
      const legacy = discord ? `discord:${connection.id}:${route.channelId || route.chatId}`
        : connection.id === 'default' ? `telegram:${route.chatId}:${route.topicId ?? 'root'}`.slice(0,128)
        : `telegram:${connection.id}:${route.chatId}:${route.topicId ?? 'root'}`;
      const label = `${discord ? 'Discord' : 'Telegram'} · ${title}${topic ? ` · ${topic}` : ''}`;
      labels.push({ agentId: route.agentId, sessionId: route.sessionId || legacy, label, disambiguator: connection.name?.trim() || '' });
    }
  }
  return { labels };
}
