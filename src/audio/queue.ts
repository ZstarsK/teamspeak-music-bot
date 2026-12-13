export enum PlayMode {
  Sequential = "seq",
  Loop = "loop",
  Random = "random",
  RandomLoop = "rloop",
}

export interface QueuedSong {
  id: string;
  name: string;
  artist: string;
  album: string;
  platform: "netease" | "qq" | "bilibili" | "youtube" | "spotify";
  url?: string; // resolved lazily at play time
  mediaId?: string;
  accountId?: string;
  coverUrl: string;
  duration: number; // seconds
}

export interface PlayQueueSnapshot {
  songs: QueuedSong[];
  currentIndex: number;
  mode: PlayMode;
}

const QUEUE_PLATFORMS = new Set<QueuedSong["platform"]>(["netease", "qq", "bilibili", "youtube", "spotify"]);
const PLAY_MODES = new Set<string>(Object.values(PlayMode));

function sanitizeQueuedSong(value: unknown): QueuedSong | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== "string" || !raw.id) return null;
  if (!QUEUE_PLATFORMS.has(raw.platform as QueuedSong["platform"])) return null;
  const song: QueuedSong = {
    id: raw.id,
    name: typeof raw.name === "string" ? raw.name : "",
    artist: typeof raw.artist === "string" ? raw.artist : "",
    album: typeof raw.album === "string" ? raw.album : "",
    platform: raw.platform as QueuedSong["platform"],
    coverUrl: typeof raw.coverUrl === "string" ? raw.coverUrl : "",
    duration: typeof raw.duration === "number" && Number.isFinite(raw.duration) ? raw.duration : 0,
  };
  // Resolved stream URLs expire, so they are never carried over.
  if (typeof raw.mediaId === "string") song.mediaId = raw.mediaId;
  if (typeof raw.accountId === "string") song.accountId = raw.accountId;
  return song;
}

export class PlayQueue {
  private songs: QueuedSong[] = [];
  private currentIndex = -1;
  private mode: PlayMode = PlayMode.Sequential;
  private playedIndices = new Set<number>();

  add(song: QueuedSong): void {
    this.songs.push(song);
  }

  addMany(songs: QueuedSong[]): void {
    this.songs.push(...songs);
  }

  remove(index: number): QueuedSong | null {
    if (index < 0 || index >= this.songs.length) return null;
    const [removed] = this.songs.splice(index, 1);

    if (index < this.currentIndex) {
      this.currentIndex--;
    } else if (index === this.currentIndex) {
      this.currentIndex--;
    }

    // Rebuild playedIndices to account for shifted indices
    const newPlayed = new Set<number>();
    for (const idx of this.playedIndices) {
      if (idx === index) continue;
      newPlayed.add(idx > index ? idx - 1 : idx);
    }
    this.playedIndices = newPlayed;

    return removed;
  }

  clear(): void {
    this.songs = [];
    this.currentIndex = -1;
    this.playedIndices.clear();
  }

  play(): QueuedSong | null {
    if (this.songs.length === 0) return null;
    this.playedIndices.clear();
    this.currentIndex = 0;
    this.playedIndices.add(0);
    return this.songs[0];
  }

  playAt(index: number): QueuedSong | null {
    if (index < 0 || index >= this.songs.length) return null;
    this.playedIndices.clear();
    this.currentIndex = index;
    this.playedIndices.add(index);
    return this.songs[index];
  }

  next(): QueuedSong | null {
    if (this.songs.length === 0) return null;

    switch (this.mode) {
      case PlayMode.Sequential: {
        const nextIndex = this.currentIndex + 1;
        if (nextIndex >= this.songs.length) return null;
        this.currentIndex = nextIndex;
        return this.songs[nextIndex];
      }
      case PlayMode.Loop: {
        this.currentIndex = (this.currentIndex + 1) % this.songs.length;
        return this.songs[this.currentIndex];
      }
      case PlayMode.Random: {
        const unplayed: number[] = [];
        for (let i = 0; i < this.songs.length; i++) {
          if (!this.playedIndices.has(i)) unplayed.push(i);
        }
        if (unplayed.length === 0) return null;
        const nextIndex =
          unplayed[Math.floor(Math.random() * unplayed.length)];
        this.currentIndex = nextIndex;
        this.playedIndices.add(nextIndex);
        return this.songs[nextIndex];
      }
      case PlayMode.RandomLoop: {
        if (this.songs.length === 1) {
          this.currentIndex = 0;
          return this.songs[0];
        }
        let idx: number;
        do {
          idx = Math.floor(Math.random() * this.songs.length);
        } while (idx === this.currentIndex);
        this.currentIndex = idx;
        return this.songs[idx];
      }
    }
  }

  prev(): QueuedSong | null {
    if (this.songs.length === 0) return null;
    const prevIndex = this.currentIndex - 1;
    if (prevIndex < 0) {
      // In Sequential mode, don't wrap around
      if (this.mode === PlayMode.Sequential) return null;
      this.currentIndex = this.songs.length - 1;
    } else {
      this.currentIndex = prevIndex;
    }
    this.playedIndices.add(this.currentIndex);
    return this.songs[this.currentIndex];
  }

  current(): QueuedSong | null {
    if (this.currentIndex < 0 || this.currentIndex >= this.songs.length)
      return null;
    return this.songs[this.currentIndex];
  }

  list(): QueuedSong[] {
    return [...this.songs];
  }

  size(): number {
    return this.songs.length;
  }

  isEmpty(): boolean {
    return this.songs.length === 0;
  }

  getMode(): PlayMode {
    return this.mode;
  }

  setMode(mode: PlayMode): void {
    this.mode = mode;
    this.playedIndices.clear();
    if (this.currentIndex >= 0) {
      this.playedIndices.add(this.currentIndex);
    }
  }

  getCurrentIndex(): number {
    return this.currentIndex;
  }

  snapshot(): PlayQueueSnapshot {
    return {
      songs: this.songs.map(({ url: _url, ...song }) => song),
      currentIndex: this.currentIndex,
      mode: this.mode,
    };
  }

  /** Replace the queue with a saved snapshot; malformed entries are dropped. */
  restore(snapshot: unknown): number {
    const raw = snapshot && typeof snapshot === "object" ? (snapshot as Record<string, unknown>) : {};
    const rawSongs = Array.isArray(raw.songs) ? raw.songs : [];
    const songs: QueuedSong[] = [];
    let currentIndex = -1;
    const savedIndex = typeof raw.currentIndex === "number" ? raw.currentIndex : -1;
    rawSongs.forEach((entry, index) => {
      const song = sanitizeQueuedSong(entry);
      if (!song) return;
      if (index === savedIndex) currentIndex = songs.length;
      songs.push(song);
    });
    this.songs = songs;
    this.currentIndex = currentIndex;
    this.mode = PLAY_MODES.has(raw.mode as string) ? (raw.mode as PlayMode) : PlayMode.Sequential;
    this.playedIndices = new Set(currentIndex >= 0 ? [currentIndex] : []);
    return songs.length;
  }
}
