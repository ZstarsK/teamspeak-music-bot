import { defineStore } from 'pinia';
import axios from 'axios';
import { sendControl, type PlayerControlAction } from '../lib/control-socket.js';

export interface Song {
  id: string;
  name: string;
  artist: string;
  album: string;
  duration: number;
  coverUrl: string;
  platform: 'netease' | 'qq' | 'bilibili' | 'youtube' | 'spotify';
  mediaId?: string;
  accountId?: string;
}

export interface BotStatus {
  id: string;
  name: string;
  connected: boolean;
  playing: boolean;
  paused: boolean;
  currentSong: Song | null;
  queueSize: number;
  volume: number;
  playMode: string;
  elapsed?: number;
  duckingEnabled?: boolean;
  duckingVolumePercent?: number;
  duckingRecoveryMs?: number;
  duckingThresholdDb?: number;
  duckingActive?: boolean;
  duckingActivity?: DuckingActivity | null;
}

export interface DuckingActivity {
  clientId: number;
  codec: number;
  packetBytes: number;
  sampledAt: number;
  levelDb: number | null;
  thresholdDb: number;
  overThreshold: boolean;
  consecutiveLoudFrames: number;
  requiredConsecutiveFrames: number;
  triggered: boolean;
  decodeError: boolean;
  reason: string;
  active: boolean;
}

export interface PlaylistItem {
  id: string;
  name: string;
  coverUrl: string;
  songCount: number;
  platform: string;
  account?: {
    id: string;
    name: string;
    platform: string;
    avatarUrl?: string;
  };
}

interface TimingState {
  serverElapsed: number;
  serverSyncTime: number;
  wasPlaying: boolean;
}

const HOME_CACHE_TTL = 5 * 60 * 1000;
/**
 * How long a volume set here outranks the server's reports. Updates sent
 * before the change can still arrive afterwards over the slow link and
 * would make the slider jump back.
 */
const VOLUME_OVERRIDE_MS = 3000;

/** Volume requests per bot: one in flight, and only the newest value waits. */
const volumeSenders: Record<string, { inFlight: boolean; pending: number | null }> = {};
const volumeOverrides: Record<string, { value: number; until: number }> = {};

/**
 * Run a player control over the WebSocket, or over HTTP when it is not
 * connected; HTTP takes `httpBody`, as the player API expects.
 */
async function playerControl(
  botId: string,
  action: PlayerControlAction,
  value?: unknown,
  httpBody?: Record<string, unknown>,
): Promise<void> {
  const viaSocket = sendControl(botId, action, value);
  if (viaSocket) {
    await viaSocket;
    return;
  }
  await axios.post(`/api/player/${botId}/${action}`, httpBody);
}

function withVolumeOverride(botId: string, status: BotStatus): BotStatus {
  const override = volumeOverrides[botId];
  if (!override) return status;
  if (status.volume === override.value || Date.now() > override.until) {
    delete volumeOverrides[botId];
    return status;
  }
  return { ...status, volume: override.value };
}

function defaultTiming(): TimingState {
  return { serverElapsed: 0, serverSyncTime: 0, wasPlaying: false };
}

export const usePlayerStore = defineStore('player', {
  state: () => ({
    bots: [] as BotStatus[],
    activeBotId: null as string | null,
    /** Per-bot queues keyed by botId */
    queues: {} as Record<string, Song[]>,
    /** Per-bot timing state keyed by botId */
    timings: {} as Record<string, TimingState>,
    theme: 'dark' as 'dark' | 'light',
    maxVolume: 20,

    // Home page cache
    recommendPlaylists: [] as PlaylistItem[],
    dailySongs: [] as Song[],
    userPlaylists: [] as PlaylistItem[],
    bilibiliPopular: [] as Song[],
    lastFetchTime: 0,
  }),

  getters: {
    activeBot(): BotStatus | null {
      return this.bots.find((b) => b.id === this.activeBotId) ?? this.bots[0] ?? null;
    },
    currentSong(): Song | null {
      return this.activeBot?.currentSong ?? null;
    },
    isPlaying(): boolean {
      return this.activeBot?.playing ?? false;
    },
    isPaused(): boolean {
      return this.activeBot?.paused ?? false;
    },
    /** Queue for the currently active bot */
    queue(): Song[] {
      const botId = this.activeBotId ?? this.bots[0]?.id;
      if (!botId) return [];
      return this.queues[botId] ?? [];
    },
    /** Interpolated elapsed for the active bot */
    elapsed(): number {
      const botId = this.activeBotId ?? this.bots[0]?.id;
      if (!botId || !this.activeBot?.currentSong) return 0;
      const timing = this.timings[botId] ?? defaultTiming();
      const maxDuration = this.activeBot.currentSong.duration || Infinity;
      if (!timing.wasPlaying || timing.serverSyncTime === 0) return Math.min(timing.serverElapsed, maxDuration);
      if (this.isPaused) return Math.min(timing.serverElapsed, maxDuration);
      return Math.min(timing.serverElapsed + (Date.now() - timing.serverSyncTime) / 1000, maxDuration);
    },
  },

  actions: {
    _getTiming(botId: string): TimingState {
      if (!this.timings[botId]) {
        this.timings[botId] = defaultTiming();
      }
      return this.timings[botId];
    },

    _setTiming(botId: string, partial: Partial<TimingState>) {
      const current = this._getTiming(botId);
      this.timings[botId] = { ...current, ...partial };
    },

    /** Show a change at once; the server's next update confirms or corrects it. */
    _patchBot(botId: string, partial: Partial<BotStatus>) {
      const index = this.bots.findIndex((b) => b.id === botId);
      if (index >= 0) this.bots[index] = { ...this.bots[index], ...partial };
    },

    /** A control request failed: drop the optimistic state for the server's. */
    async _recoverFromFailedControl(err: unknown) {
      console.warn('Player control failed', err);
      try {
        await this.fetchBots();
      } catch {
        // the WebSocket brings the state back once the server is reachable
      }
    },

    getQueueForBot(botId: string): Song[] {
      return this.queues[botId] ?? [];
    },

    setActiveBotId(id: string) {
      this.activeBotId = id;
      // Fetch queue for newly active bot if we don't have it yet
      if (!this.queues[id]) {
        this.fetchQueue();
      }
    },

    updateBotStatus(botId: string, incoming: BotStatus) {
      const status = withVolumeOverride(botId, incoming);
      const prev = this.bots.find((b) => b.id === botId);
      const prevSongId = prev?.currentSong?.id;

      const index = this.bots.findIndex((b) => b.id === botId);
      if (index >= 0) {
        this.bots[index] = status;
      } else {
        this.bots.push(status);
      }

      // Sync elapsed from server status — always per-bot
      if (status.elapsed !== undefined) {
        this._setTiming(botId, {
          serverElapsed: status.elapsed,
          serverSyncTime: Date.now(),
          wasPlaying: status.playing && !status.paused,
        });
      }

      // Song changed — reset timing for this bot
      if (status.currentSong?.id !== prevSongId) {
        this._setTiming(botId, {
          serverElapsed: status.elapsed ?? 0,
          serverSyncTime: Date.now(),
          wasPlaying: status.playing && !status.paused,
        });
      }
    },

    updateDuckingActivity(botId: string, activity: DuckingActivity | null) {
      const existing = this.bots.find((b) => b.id === botId);
      if (!existing) return;
      existing.duckingActivity = activity;
      existing.duckingActive = activity?.active ?? false;
    },

    removeBotStatus(botId: string) {
      this.bots = this.bots.filter((b) => b.id !== botId);
      delete this.queues[botId];
      delete this.timings[botId];
    },

    setQueue(botId: string, queue: Song[]) {
      this.queues[botId] = queue;
    },

    toggleTheme() {
      this.theme = this.theme === 'dark' ? 'light' : 'dark';
      localStorage.setItem('theme', this.theme);
    },

    loadTheme() {
      const saved = localStorage.getItem('theme') as 'dark' | 'light' | null;
      if (saved) this.theme = saved;
    },

    async fetchGlobalSettings() {
      try {
        const res = await axios.get('/api/bot/settings');
        this.maxVolume = typeof res.data.maxVolume === 'number' ? res.data.maxVolume : 20;
      } catch {
        // ignore
      }
    },

    async startBotInstance(id: string) {
      await axios.post(`/api/bot/${id}/start`);
    },

    async stopBotInstance(id: string) {
      await axios.post(`/api/bot/${id}/stop`);
    },

    async fetchBots() {
      const res = await axios.get('/api/bot');
      this.bots = (res.data.bots as BotStatus[]).map((bot) => withVolumeOverride(bot.id, bot));
      if (!this.activeBotId && this.bots.length > 0) {
        this.activeBotId = this.bots[0].id;
      }
      // Sync elapsed from each bot's status
      for (const bot of this.bots) {
        if (bot.elapsed !== undefined) {
          this._setTiming(bot.id, {
            serverElapsed: bot.elapsed,
            serverSyncTime: Date.now(),
            wasPlaying: bot.playing && !bot.paused,
          });
        }
      }
    },

    /** The server's periodic position for a playing bot (over the WebSocket). */
    applyServerElapsed(botId: string, elapsed: unknown) {
      const bot = this.bots.find((b) => b.id === botId);
      // Sent before a pause this page already shows: keep the frozen position.
      if (!bot || !bot.playing || bot.paused || typeof elapsed !== 'number' || !Number.isFinite(elapsed)) return;
      this._setTiming(botId, {
        serverElapsed: elapsed,
        serverSyncTime: Date.now(),
        wasPlaying: true,
      });
    },

    /** Poll server for real elapsed time for active bot */
    async syncElapsed() {
      if (!this.activeBotId || !this.isPlaying) return;
      try {
        const res = await axios.get(`/api/player/${this.activeBotId}/elapsed`);
        this._setTiming(this.activeBotId, {
          serverElapsed: res.data.elapsed,
          serverSyncTime: Date.now(),
          wasPlaying: true,
        });
      } catch {
        // ignore
      }
    },

    async fetchQueue() {
      if (!this.activeBotId) return;
      try {
        const res = await axios.get(`/api/player/${this.activeBotId}/queue`);
        this.queues[this.activeBotId] = res.data.queue ?? [];
      } catch {
        // ignore
      }
    },

    async fetchQueueForBot(botId: string) {
      try {
        const res = await axios.get(`/api/player/${botId}/queue`);
        this.queues[botId] = res.data.queue ?? [];
      } catch {
        // ignore
      }
    },

    _syncAfterAction() {
      if (!this.activeBotId) return;
      this._setTiming(this.activeBotId, {
        serverSyncTime: Date.now(),
        wasPlaying: true,
      });
      // Sync from server after a short delay for accuracy
      setTimeout(() => this.syncElapsed(), 500);
    },

    async playAtIndex(index: number) {
      if (!this.activeBotId) return;
      await axios.post(`/api/player/${this.activeBotId}/play-at`, { index });
      this._setTiming(this.activeBotId, { serverElapsed: 0 });
      this._syncAfterAction();
    },

    async play(query: string, platform = 'spotify') {
      if (!this.activeBotId) return;
      await axios.post(`/api/player/${this.activeBotId}/play`, { query, platform });
      this._setTiming(this.activeBotId, { serverElapsed: 0 });
      this._syncAfterAction();
    },

    async playById(songId: string, platform = 'spotify', song?: Song) {
      if (!this.activeBotId) return;
      await axios.post(`/api/player/${this.activeBotId}/play-by-id`, { songId, platform, song });
      this._setTiming(this.activeBotId, { serverElapsed: 0 });
      this._syncAfterAction();
    },

    async addToQueue(query: string, platform = 'spotify') {
      if (!this.activeBotId) return;
      await axios.post(`/api/player/${this.activeBotId}/add`, { query, platform });
    },

    async addToQueueById(songId: string, platform = 'spotify', song?: Song) {
      if (!this.activeBotId) return;
      await axios.post(`/api/player/${this.activeBotId}/add-by-id`, { songId, platform, song });
    },

    async playPlaylist(playlistId: string, platform = 'spotify', startIndex?: number, accountId?: string) {
      if (!this.activeBotId) return;
      await axios.post(`/api/player/${this.activeBotId}/play-playlist`, {
        playlistId,
        platform,
        ...(typeof startIndex === 'number' ? { startIndex } : {}),
        ...(typeof accountId === 'string' && accountId ? { accountId } : {}),
      });
      this._setTiming(this.activeBotId, { serverElapsed: 0 });
      this._syncAfterAction();
    },

    async pause() {
      const botId = this.activeBotId;
      if (!botId) return;
      // Freeze elapsed at current interpolated value
      this._setTiming(botId, {
        serverElapsed: this.elapsed,
        wasPlaying: false,
      });
      this._patchBot(botId, { playing: false, paused: true });
      try {
        await playerControl(botId, 'pause');
      } catch (err) {
        await this._recoverFromFailedControl(err);
      }
    },

    async resume() {
      const botId = this.activeBotId;
      if (!botId) return;
      this._patchBot(botId, { playing: true, paused: false });
      this._setTiming(botId, {
        serverSyncTime: Date.now(),
        wasPlaying: true,
      });
      try {
        await playerControl(botId, 'resume');
      } catch (err) {
        await this._recoverFromFailedControl(err);
        return;
      }
      this._setTiming(botId, {
        serverSyncTime: Date.now(),
        wasPlaying: true,
      });
      setTimeout(() => this.syncElapsed(), 300);
    },

    async next() {
      if (!this.activeBotId) return;
      await playerControl(this.activeBotId, 'next');
      this._setTiming(this.activeBotId, { serverElapsed: 0 });
      this._syncAfterAction();
    },

    async prev() {
      if (!this.activeBotId) return;
      await playerControl(this.activeBotId, 'prev');
      this._setTiming(this.activeBotId, { serverElapsed: 0 });
      this._syncAfterAction();
    },

    async stop() {
      if (!this.activeBotId) return;
      await axios.post(`/api/player/${this.activeBotId}/stop`);
      this._setTiming(this.activeBotId, {
        serverElapsed: 0,
        serverSyncTime: 0,
        wasPlaying: false,
      });
    },

    async seek(position: number) {
      if (!this.activeBotId) return;
      await playerControl(this.activeBotId, 'seek', position, { position });
      this._setTiming(this.activeBotId, { serverElapsed: position });
      this._syncAfterAction();
    },

    /**
     * Set the volume as the slider moves. The slider follows at once; requests
     * go one at a time and only the newest waiting value is sent next, so a
     * drag cannot pile up requests or land on a stale value.
     */
    async setVolume(volume: number) {
      const botId = this.activeBotId;
      if (!botId || !Number.isFinite(volume)) return;
      const value = Math.round(Math.max(0, Math.min(this.maxVolume, volume)));
      this._patchBot(botId, { volume: value });
      volumeOverrides[botId] = { value, until: Date.now() + VOLUME_OVERRIDE_MS };

      const sender = (volumeSenders[botId] ??= { inFlight: false, pending: null });
      sender.pending = value;
      if (sender.inFlight) return;
      sender.inFlight = true;
      try {
        while (sender.pending !== null) {
          const next = sender.pending;
          sender.pending = null;
          try {
            await playerControl(botId, 'volume', next, { volume: next });
          } catch (err) {
            sender.pending = null;
            delete volumeOverrides[botId];
            await this._recoverFromFailedControl(err);
          }
        }
      } finally {
        sender.inFlight = false;
      }
      // Keep the override a moment past the last send: its update is still on the way.
      const override = volumeOverrides[botId];
      if (override) override.until = Date.now() + VOLUME_OVERRIDE_MS;
    },

    async setMode(mode: string) {
      const botId = this.activeBotId;
      if (!botId) return;
      this._patchBot(botId, { playMode: mode });
      try {
        await playerControl(botId, 'mode', mode, { mode });
      } catch (err) {
        await this._recoverFromFailedControl(err);
      }
    },

    async fetchHomeData() {
      if (this.lastFetchTime > 0 && Date.now() - this.lastFetchTime < HOME_CACHE_TTL) {
        return;
      }

      const [playlistRes, dailyRes, userRes] = await Promise.allSettled([
        axios.get('/api/music/recommend/playlists'),
        axios.get('/api/music/recommend/songs'),
        axios.get('/api/music/user/playlists'),
      ]);

      if (playlistRes.status === 'fulfilled') {
        this.recommendPlaylists = playlistRes.value.data.playlists;
      }
      if (dailyRes.status === 'fulfilled') {
        this.dailySongs = dailyRes.value.data.songs;
      }
      if (userRes.status === 'fulfilled') {
        this.userPlaylists = userRes.value.data.playlists;
      }
      this.lastFetchTime = Date.now();
    },
  },
});
