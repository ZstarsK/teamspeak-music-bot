<template>
  <div class="app" :data-theme="theme">
    <Navbar />
    <main class="main-content">
      <RouterView />
    </main>
    <Player />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted } from 'vue';
import { usePlayerStore } from './stores/player.js';
import { useWebSocket } from './composables/useWebSocket.js';
import Navbar from './components/Navbar.vue';
import Player from './components/Player.vue';

const playerStore = usePlayerStore();
const theme = computed(() => playerStore.theme);
const { connect, connected } = useWebSocket();

let syncTimer: ReturnType<typeof setInterval> | null = null;

onMounted(() => {
  playerStore.loadTheme();
  connect();
  playerStore.fetchBots();
  playerStore.fetchGlobalSettings();
  // The server pushes the position over the WebSocket; poll only without it.
  syncTimer = setInterval(() => {
    if (!connected.value) playerStore.syncElapsed();
  }, 3000);
});

onUnmounted(() => {
  if (syncTimer) clearInterval(syncTimer);
});
</script>

<style lang="scss">
.app {
  min-height: 100vh;
  background: var(--bg-primary);
  color: var(--text-primary);
}

.main-content {
  padding: 80px 10vw 80px;

  @media (max-width: 1336px) {
    padding: 80px 5vw 80px;
  }
}
</style>
