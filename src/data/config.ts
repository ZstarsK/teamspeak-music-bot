import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface DuckingSettings {
  enabled: boolean;
  volumePercent: number;
  recoveryMs: number;
  thresholdDb: number;
}

export const SPOTIFY_LIBRESPOT_AUTH_MODES = ["access-token", "credentials-cache"] as const;
export type SpotifyLibrespotAuthMode = typeof SPOTIFY_LIBRESPOT_AUTH_MODES[number];

export const SPOTIFY_PLAYBACK_BACKENDS = ["librespot", "soloist"] as const;
export type SpotifyPlaybackBackendName = typeof SPOTIFY_PLAYBACK_BACKENDS[number];

export const DEFAULT_MAX_VOLUME = 20;
export const MAX_VOLUME_CONFIG_MIN = 1;
export const MAX_VOLUME_CONFIG_MAX = 100;
export const DUCKING_VOLUME_PERCENT_MIN = 0;
export const DUCKING_VOLUME_PERCENT_MAX = 100;
export const DUCKING_RECOVERY_MS_MIN = 0;
export const DUCKING_RECOVERY_MS_MAX = 10_000;
export const DUCKING_THRESHOLD_DB_MIN = -80;
export const DUCKING_THRESHOLD_DB_MAX = 0;

export function getDefaultDuckingSettings(): DuckingSettings {
  return {
    enabled: true,
    volumePercent: 35,
    recoveryMs: 420,
    thresholdDb: -42,
  };
}

export interface BotConfig {
  webPort: number;
  locale: "zh" | "en";
  theme: "dark" | "light";
  commandPrefix: string;
  commandAliases: Record<string, string>;
  neteaseApiPort: number;
  qqMusicApiPort: number;
  adminPassword: string;
  adminGroups: number[];
  autoReturnDelay: number;
  autoPauseOnEmpty: boolean;
  idleTimeoutMinutes: number;
  maxVolume: number;
  // Public base URL used when generating share links (e.g. the bot专属链接).
  // Leave empty to use the browser's current origin. Example:
  //   "https://music.example.com" or "http://1.2.3.4:3000"
  publicUrl: string;
  // When true, Express trusts X-Forwarded-* headers from a reverse proxy
  // (nginx/Caddy/Cloudflare). Required for correct protocol/host detection
  // behind HTTPS-terminating proxies.
  trustProxy: boolean;
  spotifyClientId: string;
  spotifyClientSecret: string;
  spotifyRedirectUri: string;
  spotifyLibrespotPath: string;
  spotifyDeviceName: string;
  spotifyLibrespotAuthMode: SpotifyLibrespotAuthMode;
  // "librespot" spawns librespot per bot. "soloist" drives an already running
  // Spotify Soloist (official headless client) over its WebSocket API and
  // captures its audio from a PulseAudio sink monitor.
  spotifyPlaybackBackend: SpotifyPlaybackBackendName;
  spotifySoloistWsUrl: string;
  spotifySoloistPulseServer: string;
  spotifySoloistPulseSource: string;
  spotifySoloistParecPath: string;
  // Expected packet loss (0-100) between the bot and the TS server. Makes the
  // Opus encoder produce frames that recover faster after a lost packet.
  // 0 = libopus defaults.
  voicePacketLossPercent: number;
  // Opus bitrate for the bot's audio, in kbps, sent as constant bitrate.
  // 32-192: 192 is the most a TeamSpeak voice packet holds. 0 = libopus
  // automatic VBR (about 99 kbps for stereo music).
  voiceBitrateKbps: number;
  // Reconnect automatically (and resume the current song) after an
  // unexpected TS disconnect such as a network outage.
  autoReconnect: boolean;
}

export function getDefaultConfig(): BotConfig {
  return {
    webPort: 3000,
    locale: "zh",
    theme: "dark",
    commandPrefix: "!",
    commandAliases: { p: "play", s: "skip", n: "next" },
    neteaseApiPort: 3001,
    qqMusicApiPort: 3200,
    adminPassword: "",
    adminGroups: [],
    autoReturnDelay: 300,
    autoPauseOnEmpty: true,
    idleTimeoutMinutes: 0,
    maxVolume: DEFAULT_MAX_VOLUME,
    publicUrl: "",
    trustProxy: false,
    spotifyClientId: "",
    spotifyClientSecret: "",
    spotifyRedirectUri: "",
    spotifyLibrespotPath: "librespot",
    spotifyDeviceName: "TSMusicBot Spotify",
    spotifyLibrespotAuthMode: "access-token",
    spotifyPlaybackBackend: "librespot",
    spotifySoloistWsUrl: "ws://127.0.0.1:9090",
    spotifySoloistPulseServer: "unix:/run/tsbot-pulse/native",
    spotifySoloistPulseSource: "soloist_sink.monitor",
    spotifySoloistParecPath: "parec",
    voicePacketLossPercent: 10,
    voiceBitrateKbps: 160,
    autoReconnect: true,
  };
}

export function getConfiguredMaxVolume(config?: Partial<BotConfig> | null): number {
  const raw = config?.maxVolume;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return DEFAULT_MAX_VOLUME;
  }
  return Math.max(
    MAX_VOLUME_CONFIG_MIN,
    Math.min(MAX_VOLUME_CONFIG_MAX, Math.round(raw)),
  );
}

export function getConfiguredSpotifyLibrespotAuthMode(
  config?: Partial<BotConfig> | null,
): SpotifyLibrespotAuthMode {
  const raw = config?.spotifyLibrespotAuthMode;
  return raw === "credentials-cache" ? raw : "access-token";
}

export function getConfiguredSpotifyPlaybackBackend(
  config?: Partial<BotConfig> | null,
): SpotifyPlaybackBackendName {
  return config?.spotifyPlaybackBackend === "soloist" ? "soloist" : "librespot";
}

export function loadConfig(path: string): BotConfig {
  const defaults = getDefaultConfig();
  try {
    const raw = readFileSync(path, "utf-8");
    const partial = JSON.parse(raw) as Partial<BotConfig>;
    return { ...defaults, ...partial };
  } catch {
    return defaults;
  }
}

export function saveConfig(path: string, config: BotConfig): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(config, null, 2), "utf-8");
}
