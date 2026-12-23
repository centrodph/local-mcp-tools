import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

export const SYSTEM_SOUNDS_DIR = '/System/Library/Sounds';
export const DEFAULT_SPANISH_VOICE = 'Paulina';
export const DEFAULT_ALARM_SOUND = 'Glass';
export const DEFAULT_NOTIFY_SOUND = 'Ping';
export const DEFAULT_LOCK_PATH = path.join(os.tmpdir(), 'tool-voice-mcp.lock');

const PREFERRED_SPANISH_VOICES = [
  'Paulina (Premium)',
  'Paulina (Enhanced)',
  'Paulina (Spanish (Mexico))',
  'Paulina',
  'Mónica (Premium)',
  'Mónica (Enhanced)',
  'Mónica (Spanish (Spain))',
  'Mónica',
  'Monica',
  'Marisol (Enhanced)',
  'Marisol',
  'Jimena (Enhanced)',
  'Jimena',
  'Soledad (Enhanced)',
  'Soledad',
  'Angélica (Enhanced)',
  'Angélica',
  'Francisca (Enhanced)',
  'Francisca',
  'Flo (Spanish (Mexico))',
  'Flo (Spanish (Spain))',
  'Sandy (Spanish (Mexico))',
  'Sandy (Spanish (Spain))',
  'Shelley (Spanish (Mexico))',
  'Shelley (Spanish (Spain))',
];

/**
 * Parses the output of `say -v '?'` into structured voice entries.
 * Each line has the format: "<Name>   <locale>    # <sample>"
 *
 * @param {string} output
 * @returns {Array<{ name: string, locale: string, sample: string }>}
 */
export function parseSayVoicesOutput(output) {
  const voices = [];
  for (const rawLine of String(output || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^(.+?)\s+([a-z]{2,3}[_-][A-Z0-9]{2,4})\s+#\s*(.*)$/);
    if (!match) continue;
    voices.push({
      name: match[1].trim(),
      locale: match[2].trim(),
      sample: match[3].trim(),
    });
  }
  return voices;
}

/**
 * Picks the best available Spanish voice from a list of installed macOS voices.
 * Prefers Premium/Enhanced female Spanish voices and handles macOS names with
 * locale suffixes such as "Paulina (Spanish (Mexico))".
 *
 * @param {Array<{ name: string, locale: string }>} voices
 * @param {string} [preferred]
 * @returns {string}
 */
export function pickSpanishVoice(voices = [], preferred = DEFAULT_SPANISH_VOICE) {
  if (!Array.isArray(voices) || voices.length === 0) {
    return preferred || DEFAULT_SPANISH_VOICE;
  }

  const normalizedPreferred = String(preferred || '').trim();
  const candidates = [];
  if (normalizedPreferred) {
    candidates.push(
      `${normalizedPreferred} (Premium)`,
      `${normalizedPreferred} (Enhanced)`,
      normalizedPreferred,
    );
  }
  candidates.push(...PREFERRED_SPANISH_VOICES);

  // 1. Exact case-insensitive match
  for (const candidate of candidates) {
    const lower = candidate.toLowerCase();
    const exact = voices.find((v) => v.name.toLowerCase() === lower);
    if (exact) return exact.name;
  }

  // 2. Prefix match for macOS names like "Paulina (Spanish (Mexico))"
  if (normalizedPreferred) {
    const prefix = `${normalizedPreferred.toLowerCase()} (`;
    const prefixed = voices.find(
      (v) => v.name.toLowerCase().startsWith(prefix) && /^es[_-]/i.test(v.locale),
    );
    if (prefixed) return prefixed.name;
  }

  const anySpanish = voices.find((v) => /^es[_-]/i.test(v.locale));
  if (anySpanish) return anySpanish.name;

  return preferred || DEFAULT_SPANISH_VOICE;
}

/**
 * Lists macOS system sound names from `/System/Library/Sounds`.
 *
 * @param {{ soundsDir?: string }} [options]
 * @returns {Array<{ name: string, path: string }>}
 */
export function listSystemSounds(options = {}) {
  const dir = options.soundsDir || SYSTEM_SOUNDS_DIR;
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((file) => /\.(aiff|aif|wav|mp3|m4a|caf)$/i.test(file))
    .sort((a, b) => a.localeCompare(b))
    .map((file) => ({
      name: path.basename(file, path.extname(file)),
      path: path.join(dir, file),
    }));
}

/**
 * Resolves a sound name (e.g. "Glass") or custom file path to an existing audio file path.
 *
 * @param {string} [sound]
 * @param {{ soundsDir?: string }} [options]
 * @returns {{ name: string, path: string }}
 */
export function resolveSoundFile(sound, options = {}) {
  const requested = String(sound || DEFAULT_ALARM_SOUND).trim();
  if (!requested) {
    return resolveSoundFile(DEFAULT_ALARM_SOUND, options);
  }

  // If the user passed a file path (absolute or relative with path separator)
  if (requested.includes(path.sep) || requested.startsWith('.')) {
    const resolvedPath = path.resolve(requested);
    if (!fs.existsSync(resolvedPath)) {
      throw new Error(`Audio file not found: ${resolvedPath}`);
    }
    return {
      name: path.basename(resolvedPath, path.extname(resolvedPath)),
      path: resolvedPath,
    };
  }

  const systemSounds = listSystemSounds(options);
  const normalizedTarget = requested.replace(/\.(aiff|aif|wav|mp3|m4a|caf)$/i, '').toLowerCase();
  const match = systemSounds.find((item) => item.name.toLowerCase() === normalizedTarget);
  if (match) return match;

  const available = systemSounds.map((s) => s.name).join(', ');
  throw new Error(
    `Unknown system sound "${requested}".${available ? ` Available sounds: ${available}` : ''}`,
  );
}

function defaultSpawnCommand(command, args) {
  return spawn(command, args, {
    stdio: 'ignore',
  });
}

function defaultExecFile(command, args) {
  return execFileAsync(command, args, { encoding: 'utf8' });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another user; ESRCH means it does not exist.
    return err?.code === 'EPERM';
  }
}

/**
 * Native macOS voice and alarm playback service using `say` and `afplay`.
 * Uses an internal FIFO queue plus a cross-process atomic lock so concurrent calls
 * from one or multiple MCP server processes never talk over each other.
 */
export class VoiceService {
  /**
   * @param {{
   *   defaultVoice?: string,
   *   defaultRate?: number,
   *   defaultSound?: string,
   *   platform?: string,
   *   soundsDir?: string,
   *   useCrossProcessLock?: boolean,
   *   lockPath?: string,
   *   lockPollMs?: number,
   *   lockStaleMs?: number,
   *   spawnFn?: typeof defaultSpawnCommand,
   *   execFileFn?: typeof defaultExecFile,
   *   sleepFn?: typeof sleep,
   * }} [options]
   */
  constructor(options = {}) {
    this.platform = options.platform || process.platform;
    this.soundsDir = options.soundsDir || SYSTEM_SOUNDS_DIR;
    this.defaultVoice = (options.defaultVoice || process.env.VOICE_DEFAULT_VOICE || DEFAULT_SPANISH_VOICE).trim();
    const envRate = Number(options.defaultRate ?? process.env.VOICE_DEFAULT_RATE);
    this.defaultRate = Number.isFinite(envRate) && envRate >= 80 && envRate <= 400 ? Math.round(envRate) : undefined;
    this.defaultSound = (options.defaultSound || process.env.VOICE_DEFAULT_SOUND || DEFAULT_ALARM_SOUND).trim();
    this.useCrossProcessLock = options.useCrossProcessLock !== false;
    this.lockPath = options.lockPath || process.env.VOICE_LOCK_PATH || DEFAULT_LOCK_PATH;
    this.lockPollMs = Number.isFinite(Number(options.lockPollMs)) ? Math.max(10, Number(options.lockPollMs)) : 100;
    this.lockStaleMs = Number.isFinite(Number(options.lockStaleMs)) ? Math.max(500, Number(options.lockStaleMs)) : 120_000;
    this.spawnFn = options.spawnFn || defaultSpawnCommand;
    this.execFileFn = options.execFileFn || defaultExecFile;
    this.sleepFn = options.sleepFn || sleep;

    this._ownerId = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this._lockHeartbeat = null;
    this._holdingLock = false;
    this._exitHandlerRegistered = false;

    this._queue = [];
    this._running = false;
    this._activeChild = null;
    this._cachedVoices = null;
    this._cancelledGeneration = 0;
  }

  _assertMacOS() {
    if (this.platform !== 'darwin') {
      throw new Error(`Native macOS audio requires darwin platform (current: ${this.platform}).`);
    }
  }

  /**
   * Lists installed macOS `say` voices.
   *
   * @param {{ language?: string, refresh?: boolean }} [options]
   * @returns {Promise<Array<{ name: string, locale: string, sample: string }>>}
   */
  async listVoices(options = {}) {
    this._assertMacOS();
    if (!this._cachedVoices || options.refresh) {
      const { stdout } = await this.execFileFn('say', ['-v', '?']);
      this._cachedVoices = parseSayVoicesOutput(stdout);
    }

    const lang = String(options.language ?? 'es').trim().toLowerCase();
    if (!lang || lang === 'all') {
      return [...this._cachedVoices];
    }

    return this._cachedVoices.filter((v) => v.locale.toLowerCase().startsWith(lang));
  }

  /**
   * Lists available macOS system sounds.
   */
  listSounds() {
    return listSystemSounds({ soundsDir: this.soundsDir });
  }

  /**
   * Resolves the voice name to use, defaulting to a Spanish voice.
   * @param {string} [requestedVoice]
   * @returns {Promise<string>}
   */
  async resolveVoice(requestedVoice) {
    if (requestedVoice && String(requestedVoice).trim()) {
      return String(requestedVoice).trim();
    }
    try {
      const allVoices = await this.listVoices({ language: 'all' });
      return pickSpanishVoice(allVoices, this.defaultVoice);
    } catch {
      return this.defaultVoice || DEFAULT_SPANISH_VOICE;
    }
  }

  /**
   * Stops any currently playing voice/alarm and clears all queued audio tasks.
   *
   * @returns {{ stoppedCurrent: boolean, clearedQueued: number }}
   */
  stopAudio() {
    this._cancelledGeneration += 1;
    const clearedQueued = this._queue.length;

    while (this._queue.length > 0) {
      const item = this._queue.shift();
      item.resolve({ cancelled: true });
    }

    let stoppedCurrent = false;
    if (this._activeChild) {
      stoppedCurrent = true;
      try {
        this._activeChild.kill('SIGTERM');
      } catch {
        // Process may already have exited
      }
      this._activeChild = null;
    }

    return { stoppedCurrent, clearedQueued };
  }

  _runProcess(command, args, generation) {
    return new Promise((resolve, reject) => {
      if (generation !== this._cancelledGeneration) {
        resolve({ cancelled: true });
        return;
      }

      let child;
      try {
        child = this.spawnFn(command, args);
      } catch (error) {
        reject(error);
        return;
      }

      this._activeChild = child;
      let settled = false;

      const finish = (err, result) => {
        if (settled) return;
        settled = true;
        if (this._activeChild === child) {
          this._activeChild = null;
        }
        if (err) reject(err);
        else resolve(result);
      };

      child.on('error', (err) => {
        finish(err);
      });

      child.on('close', (code, signal) => {
        if (generation !== this._cancelledGeneration || signal === 'SIGTERM' || signal === 'SIGKILL') {
          finish(null, { cancelled: true, code, signal });
          return;
        }
        if (code === 0 || code === null) {
          finish(null, { cancelled: false, code: code ?? 0 });
        } else {
          finish(new Error(`Command "${command}" exited with code ${code}`));
        }
      });
    });
  }

  _enqueue(taskFn, { interrupt = false } = {}) {
    if (interrupt) {
      this.stopAudio();
    }

    const generation = this._cancelledGeneration;
    let resolvePromise;
    let rejectPromise;
    const promise = new Promise((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });

    this._queue.push({
      taskFn,
      generation,
      resolve: resolvePromise,
      reject: rejectPromise,
    });

    this._drainQueue();
    return promise;
  }

  _ownerFilePath() {
    return path.join(this.lockPath, 'owner.json');
  }

  _writeLockOwner() {
    const now = Date.now();
    const payload = JSON.stringify({
      pid: process.pid,
      ownerId: this._ownerId,
      acquiredAt: now,
      heartbeatAt: now,
    });
    fs.writeFileSync(this._ownerFilePath(), payload, 'utf8');
  }

  _isLockStale() {
    try {
      const ownerPath = this._ownerFilePath();
      if (fs.existsSync(ownerPath)) {
        const raw = fs.readFileSync(ownerPath, 'utf8');
        const owner = JSON.parse(raw);
        if (owner.pid && owner.pid !== process.pid && !isProcessAlive(owner.pid)) {
          return true;
        }
        const lastSeen = Number(owner.heartbeatAt || owner.acquiredAt || 0);
        if (lastSeen > 0 && Date.now() - lastSeen > this.lockStaleMs) {
          return true;
        }
        return false;
      }

      // Directory exists without owner.json (race window during creation or crash)
      const stat = fs.statSync(this.lockPath);
      return Date.now() - stat.mtimeMs > Math.min(this.lockStaleMs, 3000);
    } catch {
      return false;
    }
  }

  _registerExitCleanup() {
    if (this._exitHandlerRegistered) return;
    this._exitHandlerRegistered = true;
    process.once('exit', () => {
      this._releaseCrossProcessLock();
    });
  }

  async _acquireCrossProcessLock(generation) {
    if (!this.useCrossProcessLock) return true;

    while (generation === this._cancelledGeneration) {
      try {
        fs.mkdirSync(this.lockPath);
        try {
          this._writeLockOwner();
        } catch {
          // Best-effort metadata write
        }
        this._holdingLock = true;
        this._registerExitCleanup();
        this._lockHeartbeat = setInterval(() => {
          if (!this._holdingLock) return;
          try {
            this._writeLockOwner();
          } catch {
            // Ignore transient heartbeat errors
          }
        }, 1000);
        if (typeof this._lockHeartbeat.unref === 'function') {
          this._lockHeartbeat.unref();
        }
        return true;
      } catch (err) {
        if (err?.code !== 'EEXIST') {
          // Unexpected filesystem error: proceed without blocking audio permanently
          return true;
        }

        if (this._isLockStale()) {
          try {
            fs.rmSync(this.lockPath, { recursive: true, force: true });
          } catch {
            // Another contender may have cleaned it up first
          }
          continue;
        }

        await this.sleepFn(this.lockPollMs);
      }
    }

    return false;
  }

  _releaseCrossProcessLock() {
    if (this._lockHeartbeat) {
      clearInterval(this._lockHeartbeat);
      this._lockHeartbeat = null;
    }
    if (!this._holdingLock) return;
    this._holdingLock = false;

    try {
      const ownerPath = this._ownerFilePath();
      if (fs.existsSync(ownerPath)) {
        const owner = JSON.parse(fs.readFileSync(ownerPath, 'utf8'));
        if (owner.ownerId && owner.ownerId !== this._ownerId) {
          return;
        }
      }
      fs.rmSync(this.lockPath, { recursive: true, force: true });
    } catch {
      // Lock already removed
    }
  }

  async _drainQueue() {
    if (this._running) return;
    this._running = true;

    try {
      while (this._queue.length > 0) {
        const item = this._queue.shift();
        if (item.generation !== this._cancelledGeneration) {
          item.resolve({ cancelled: true });
          continue;
        }

        const acquired = await this._acquireCrossProcessLock(item.generation);
        if (!acquired || item.generation !== this._cancelledGeneration) {
          this._releaseCrossProcessLock();
          item.resolve({ cancelled: true });
          continue;
        }

        try {
          const result = await item.taskFn(item.generation);
          item.resolve(result);
        } catch (error) {
          item.reject(error);
        } finally {
          this._releaseCrossProcessLock();
        }
      }
    } finally {
      this._running = false;
    }
  }

  /**
   * Speaks text aloud in Spanish (by default) using macOS `say`.
   *
   * @param {{
   *   text: string,
   *   voice?: string,
   *   rate?: number,
   *   wait?: boolean,
   *   interrupt?: boolean,
   * }} options
   */
  async speak(options) {
    this._assertMacOS();
    const text = String(options?.text ?? '').trim();
    if (!text) {
      throw new Error('Text to speak cannot be empty.');
    }

    const voice = await this.resolveVoice(options?.voice);
    const rate = options?.rate !== undefined ? Math.round(Number(options.rate)) : this.defaultRate;
    if (rate !== undefined && (!Number.isFinite(rate) || rate < 80 || rate > 400)) {
      throw new Error('Speech rate must be between 80 and 400 words per minute.');
    }

    const wait = Boolean(options?.wait);
    const interrupt = Boolean(options?.interrupt);

    const args = ['-v', voice];
    if (rate !== undefined) {
      args.push('-r', String(rate));
    }
    args.push(text);

    const playbackPromise = this._enqueue(
      (generation) => this._runProcess('say', args, generation),
      { interrupt },
    );

    if (wait) {
      const outcome = await playbackPromise;
      return {
        status: outcome?.cancelled ? 'cancelled' : 'completed',
        voice,
        rate: rate ?? null,
        text,
      };
    }

    // Prevent unhandled rejection if background playback fails
    playbackPromise.catch(() => {});

    return {
      status: 'queued',
      voice,
      rate: rate ?? null,
      text,
      queueLength: this._queue.length,
    };
  }

  /**
   * Plays a macOS system alarm/notification sound or custom audio file via `afplay`.
   *
   * @param {{
   *   sound?: string,
   *   repeat?: number,
   *   volume?: number,
   *   intervalMs?: number,
   *   wait?: boolean,
   *   interrupt?: boolean,
   * }} [options]
   */
  async playAlarm(options = {}) {
    this._assertMacOS();
    const resolved = resolveSoundFile(options.sound || this.defaultSound, { soundsDir: this.soundsDir });

    const repeat = options.repeat !== undefined ? Math.round(Number(options.repeat)) : 1;
    if (!Number.isFinite(repeat) || repeat < 1 || repeat > 10) {
      throw new Error('repeat must be an integer between 1 and 10.');
    }

    const volume = options.volume !== undefined ? Number(options.volume) : 1;
    if (!Number.isFinite(volume) || volume < 0.1 || volume > 2) {
      throw new Error('volume must be a number between 0.1 and 2.0.');
    }

    const intervalMs = options.intervalMs !== undefined ? Math.round(Number(options.intervalMs)) : 250;
    if (!Number.isFinite(intervalMs) || intervalMs < 0 || intervalMs > 5000) {
      throw new Error('intervalMs must be between 0 and 5000.');
    }

    const wait = Boolean(options.wait);
    const interrupt = Boolean(options.interrupt);

    const args = ['-v', String(volume), resolved.path];

    const playbackPromise = this._enqueue(
      async (generation) => {
        for (let i = 0; i < repeat; i += 1) {
          if (generation !== this._cancelledGeneration) {
            return { cancelled: true };
          }
          const res = await this._runProcess('afplay', args, generation);
          if (res?.cancelled) return res;
          if (i < repeat - 1 && intervalMs > 0) {
            await this.sleepFn(intervalMs);
          }
        }
        return { cancelled: false };
      },
      { interrupt },
    );

    if (wait) {
      const outcome = await playbackPromise;
      return {
        status: outcome?.cancelled ? 'cancelled' : 'completed',
        sound: resolved.name,
        path: resolved.path,
        repeat,
        volume,
      };
    }

    playbackPromise.catch(() => {});

    return {
      status: 'queued',
      sound: resolved.name,
      path: resolved.path,
      repeat,
      volume,
      queueLength: this._queue.length,
    };
  }

  /**
   * Plays a short attention sound followed by speaking text in Spanish.
   *
   * @param {{
   *   text: string,
   *   sound?: string,
   *   voice?: string,
   *   rate?: number,
   *   repeat?: number,
   *   volume?: number,
   *   wait?: boolean,
   *   interrupt?: boolean,
   * }} options
   */
  async notify(options) {
    this._assertMacOS();
    const text = String(options?.text ?? '').trim();
    if (!text) {
      throw new Error('Text to speak cannot be empty.');
    }

    const resolvedSound = resolveSoundFile(options?.sound || DEFAULT_NOTIFY_SOUND, { soundsDir: this.soundsDir });
    const voice = await this.resolveVoice(options?.voice);
    const rate = options?.rate !== undefined ? Math.round(Number(options.rate)) : this.defaultRate;
    if (rate !== undefined && (!Number.isFinite(rate) || rate < 80 || rate > 400)) {
      throw new Error('Speech rate must be between 80 and 400 words per minute.');
    }

    const repeat = options?.repeat !== undefined ? Math.round(Number(options.repeat)) : 1;
    if (!Number.isFinite(repeat) || repeat < 1 || repeat > 10) {
      throw new Error('repeat must be an integer between 1 and 10.');
    }

    const volume = options?.volume !== undefined ? Number(options.volume) : 1;
    if (!Number.isFinite(volume) || volume < 0.1 || volume > 2) {
      throw new Error('volume must be a number between 0.1 and 2.0.');
    }

    const wait = Boolean(options?.wait);
    const interrupt = Boolean(options?.interrupt);

    const soundArgs = ['-v', String(volume), resolvedSound.path];
    const sayArgs = ['-v', voice];
    if (rate !== undefined) {
      sayArgs.push('-r', String(rate));
    }
    sayArgs.push(text);

    const playbackPromise = this._enqueue(
      async (generation) => {
        for (let i = 0; i < repeat; i += 1) {
          if (generation !== this._cancelledGeneration) return { cancelled: true };
          const res = await this._runProcess('afplay', soundArgs, generation);
          if (res?.cancelled) return res;
          if (i < repeat - 1) await this.sleepFn(200);
        }
        if (generation !== this._cancelledGeneration) return { cancelled: true };
        return this._runProcess('say', sayArgs, generation);
      },
      { interrupt },
    );

    if (wait) {
      const outcome = await playbackPromise;
      return {
        status: outcome?.cancelled ? 'cancelled' : 'completed',
        sound: resolvedSound.name,
        voice,
        rate: rate ?? null,
        text,
      };
    }

    playbackPromise.catch(() => {});

    return {
      status: 'queued',
      sound: resolvedSound.name,
      voice,
      rate: rate ?? null,
      text,
      queueLength: this._queue.length,
    };
  }
}
