import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, saveConfig } from "./data/config.js";
import { createDatabase } from "./data/database.js";
import { createQueueStore } from "./data/queue-store.js";
import { createLogger } from "./logger.js";
import { createApiServerManager } from "./music/api-server.js";
import { NeteaseProvider } from "./music/netease.js";
import { QQMusicProvider } from "./music/qq.js";
import { BiliBiliProvider } from "./music/bilibili.js";
import { SpotifyProvider } from "./music/spotify.js";
import { createCookieStore } from "./music/auth.js";
import { BotManager } from "./bot/manager.js";
import { createWebServer } from "./web/server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const DATA_DIR = path.join(ROOT_DIR, "data");
const CONFIG_PATH = path.join(ROOT_DIR, "config.json");
const DB_PATH = path.join(DATA_DIR, "tsmusicbot.db");
const LOG_DIR = path.join(DATA_DIR, "logs");
const COOKIE_DIR = path.join(DATA_DIR, "cookies");
const SPOTIFY_CACHE_DIR = path.join(DATA_DIR, "spotify-librespot");
const QUEUE_STATE_DIR = path.join(DATA_DIR, "queues");
const STATIC_DIR = path.join(ROOT_DIR, "web", "dist");

async function main() {
  const config = loadConfig(CONFIG_PATH);
  saveConfig(CONFIG_PATH, config);

  const logger = createLogger(LOG_DIR);

  // Prevent unhandled errors from crashing the process
  process.on("uncaughtException", (err) => {
    logger.error({ err }, "Uncaught exception");
  });
  process.on("unhandledRejection", (reason) => {
    logger.error({ reason }, "Unhandled promise rejection");
  });
  const db = createDatabase(DB_PATH);

  const apiServer = createApiServerManager(
    { neteasePort: config.neteaseApiPort, qqMusicPort: config.qqMusicApiPort },
    logger
  );
  await apiServer.start();

  const neteaseProvider = new NeteaseProvider(apiServer.getNeteaseBaseUrl());
  const qqProvider = new QQMusicProvider(apiServer.getQQMusicBaseUrl());
  const bilibiliProvider = new BiliBiliProvider();
  const spotifyProvider = new SpotifyProvider(config, logger);

  const cookieStore = createCookieStore(COOKIE_DIR);
  const neteaseAccounts = cookieStore.loadNeteaseAccounts();
  if (neteaseAccounts.length > 0) {
    neteaseProvider.loadAccounts(
      neteaseAccounts.map((account) => ({
        id: account.id,
        uid: account.uid,
        cookie: account.cookie,
        nickname: account.nickname,
        avatarUrl: account.avatarUrl,
      })),
      cookieStore.getNeteasePrimaryId(),
    );
  } else {
    const neteaseCookie = cookieStore.load("netease");
    if (neteaseCookie) {
      const account = await neteaseProvider.upsertAccountFromCookie(neteaseCookie, true);
      if (account) {
        cookieStore.saveNeteaseAccount({
          uid: account.uid,
          cookie: account.cookie,
          nickname: account.nickname,
          avatarUrl: account.avatarUrl,
        }, true);
      } else {
        neteaseProvider.setCookie(neteaseCookie);
      }
    }
  }
  const qqAccounts = cookieStore.loadQQAccounts();
  if (qqAccounts.length > 0) {
    qqProvider.loadAccounts(
      qqAccounts.map((account) => ({ id: account.id, cookie: account.cookie })),
      cookieStore.getQQPrimaryId(),
    );
  } else {
    const qqCookie = cookieStore.load("qq");
    if (qqCookie) qqProvider.setCookie(qqCookie);
  }
  const bilibiliCookie = cookieStore.load("bilibili");
  if (bilibiliCookie) bilibiliProvider.setCookie(bilibiliCookie);
  spotifyProvider.loadAccounts(
    cookieStore.loadSpotifyAccounts(),
    cookieStore.getSpotifyPrimaryId(),
  );
  spotifyProvider.setAccountChangeHandler((account, makePrimary = false) => {
    cookieStore.saveSpotifyAccount({
      userId: account.userId,
      displayName: account.displayName,
      accessToken: account.accessToken,
      refreshToken: account.refreshToken,
      tokenType: account.tokenType,
      scope: account.scope,
      expiresAt: account.expiresAt,
      avatarUrl: account.avatarUrl,
    }, makePrimary);
  });

  const botManager = new BotManager(
    neteaseProvider,
    qqProvider,
    bilibiliProvider,
    db,
    config,
    logger,
    spotifyProvider,
    SPOTIFY_CACHE_DIR,
    createQueueStore(QUEUE_STATE_DIR, logger),
  );
  await botManager.loadSavedBots();

  const webServer = createWebServer({
    port: config.webPort,
    botManager,
    neteaseProvider,
    qqProvider,
    bilibiliProvider,
    spotifyProvider,
    database: db,
    config,
    configPath: CONFIG_PATH,
    logger,
    cookieStore,
    staticDir: STATIC_DIR,
  });
  await webServer.start();

  logger.info({ webPort: config.webPort }, "TSMusicBot started");
  const publicUrl = (config.publicUrl ?? "").trim().replace(/\/+$/, "");
  logger.info(
    `WebUI: ${publicUrl || `http://localhost:${config.webPort}`}`
  );

  const shutdown = () => {
    logger.info("Shutting down...");
    botManager.shutdown();
    webServer.stop();
    apiServer.stop();
    db.close();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
