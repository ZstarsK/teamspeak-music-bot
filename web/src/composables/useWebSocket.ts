import { ref, onUnmounted } from 'vue';
import { usePlayerStore } from '../stores/player.js';
import { getWebSocketUrl } from '../lib/base.js';
import { handleControlResult, setControlSocket } from '../lib/control-socket.js';

export function useWebSocket() {
  const connected = ref(false);
  let ws: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  function connect() {
    const socket = new WebSocket(getWebSocketUrl('/ws'));
    ws = socket;

    socket.onopen = () => {
      connected.value = true;
      setControlSocket(socket);
      console.log('WebSocket connected');
    };

    socket.onmessage = (event) => {
      const data = JSON.parse(event.data);
      const store = usePlayerStore();

      switch (data.type) {
        case 'init':
          for (const bot of data.bots) {
            store.updateBotStatus(bot.id, bot);
          }
          break;
        case 'stateChange':
          store.updateBotStatus(data.botId, data.status);
          if (data.queue) {
            store.setQueue(data.botId, data.queue);
          } else if (!data.queueUnchanged) {
            // Queue not included in event; refresh for this specific bot
            store.fetchQueueForBot(data.botId);
          }
          break;
        case 'controlResult':
          handleControlResult(data);
          break;
        case 'elapsed':
          store.applyServerElapsed(data.botId, data.elapsed);
          break;
        case 'botConnected':
          store.updateBotStatus(data.botId, data.status);
          break;
        case 'botDisconnected':
          // Bot disconnected from TS3 but still exists — update status, don't remove
          if (data.status) {
            store.updateBotStatus(data.botId, data.status);
          } else {
            const existing = store.bots.find((b) => b.id === data.botId);
            if (existing) {
              store.updateBotStatus(data.botId, {
                ...existing,
                connected: false,
                playing: false,
                paused: false,
                currentSong: null,
              });
            }
          }
          break;
        case 'duckingActivity':
          store.updateDuckingActivity(data.botId, data.activity ?? null);
          break;
        case 'botRemoved':
          // Bot was deleted from the server — drop from local state entirely
          store.removeBotStatus(data.botId);
          if (store.activeBotId === data.botId) {
            store.activeBotId = store.bots[0]?.id ?? null;
          }
          break;
      }
    };

    socket.onclose = () => {
      connected.value = false;
      setControlSocket(null);
      // Reconnect after 3 seconds
      reconnectTimer = setTimeout(connect, 3000);
    };

    socket.onerror = () => {
      socket.close();
    };
  }

  function disconnect() {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    ws?.close();
  }

  onUnmounted(disconnect);

  return { connected, connect, disconnect };
}
