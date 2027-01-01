/**
 * Lightweight, zero-dependency CLI progress indicator.
 *
 * - Interactive TTY: animated spinner with elapsed time on a single line.
 * - CI / non-TTY: clean, ANSI-free single-line start/end status logs.
 * - Disabled (--no-progress or CHT_NO_PROGRESS=1): complete no-op.
 */

export interface ProgressStream {
  isTTY?: boolean;
  write(chunk: string): boolean;
}

export interface ProgressOptions {
  /** Total steps in a multi-step operation (renders `[step/total]`). */
  step?: number;
  total?: number;
  /** Output stream (defaults to `process.stderr` so stdout stays clean). */
  stream?: ProgressStream;
  /** Override enabled state for this indicator instance. */
  enabled?: boolean;
  /** Override TTY detection (useful in tests). */
  isTTY?: boolean;
  /** Override CI detection (useful in tests). */
  isCI?: boolean;
  /** Spinner tick interval in milliseconds (defaults to 80ms). */
  intervalMs?: number;
}

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const CLEAR_LINE = '\r\x1b[2K';
const DEFAULT_INTERVAL_MS = 80;

let globalProgressEnabled = true;

/** Enable or disable CLI progress indicators process-wide. */
export const setProgressEnabled = (enabled: boolean): void => {
  globalProgressEnabled = enabled;
};

/** Return whether CLI progress indicators are currently enabled. */
export const isProgressEnabled = (): boolean => {
  if (!globalProgressEnabled) return false;
  const envVal = process.env.CHT_NO_PROGRESS;
  if (envVal === '1' || envVal === 'true') return false;
  return true;
};

/**
 * Inspect CLI arguments for `--no-progress`, update global progress state,
 * and return the remaining arguments with `--no-progress` stripped.
 */
export const configureProgressFromArgs = (argv: readonly string[]): string[] => {
  const remaining: string[] = [];
  let disabled = false;
  for (const arg of argv) {
    if (arg === '--no-progress') {
      disabled = true;
    } else {
      remaining.push(arg);
    }
  }
  if (disabled) setProgressEnabled(false);
  return remaining;
};

const detectCI = (override?: boolean): boolean => {
  if (override !== undefined) return override;
  const ci = process.env.CI;
  return ci === 'true' || ci === '1';
};

const formatDuration = (ms: number): string => {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
};

const formatPrefix = (step?: number, total?: number): string => {
  if (step !== undefined && total !== undefined && total > 0) {
    return `[${step}/${total}] `;
  }
  return '';
};

export class ProgressIndicator {
  private label: string;
  private readonly step?: number;
  private readonly total?: number;
  private readonly stream: ProgressStream;
  private readonly enabled: boolean;
  private readonly interactive: boolean;
  private readonly intervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private frameIdx = 0;
  private startedAt = 0;
  private active = false;

  constructor(label: string, options: ProgressOptions = {}) {
    this.label = label;
    this.step = options.step;
    this.total = options.total;
    this.stream = options.stream ?? process.stderr;
    this.enabled = options.enabled ?? isProgressEnabled();
    const tty = options.isTTY ?? Boolean(this.stream.isTTY);
    const ci = detectCI(options.isCI);
    this.interactive = tty && !ci;
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  }

  /** Start the indicator (spinner in TTY, single status line in CI/non-TTY). */
  start(): this {
    if (!this.enabled || this.active) return this;
    this.active = true;
    this.startedAt = Date.now();
    this.frameIdx = 0;

    if (this.interactive) {
      this.renderFrame();
      this.timer = setInterval(() => this.renderFrame(), this.intervalMs);
      if (typeof this.timer.unref === 'function') this.timer.unref();
    } else {
      this.stream.write(`... ${formatPrefix(this.step, this.total)}${this.label}\n`);
    }
    return this;
  }

  /** Update the status message while running. */
  update(label: string): this {
    this.label = label;
    if (!this.enabled || !this.active) return this;
    if (this.interactive) {
      this.renderFrame();
    } else {
      this.stream.write(`... ${formatPrefix(this.step, this.total)}${this.label}\n`);
    }
    return this;
  }

  /** Stop the indicator and print a success line with elapsed duration. */
  succeed(message?: string): void {
    this.finish('✓', message);
  }

  /** Stop the indicator and print a failure line with elapsed duration. */
  fail(message?: string): void {
    this.finish('✗', message);
  }

  /** Stop the indicator cleanly without printing a final status line. */
  stop(): void {
    this.clearTimer();
    if (this.enabled && this.active && this.interactive) {
      this.stream.write(CLEAR_LINE);
    }
    this.active = false;
  }

  private renderFrame(): void {
    const frame = SPINNER_FRAMES[this.frameIdx % SPINNER_FRAMES.length];
    this.frameIdx += 1;
    const elapsed = formatDuration(Date.now() - this.startedAt);
    const prefix = formatPrefix(this.step, this.total);
    this.stream.write(`${CLEAR_LINE}${frame} ${prefix}${this.label} (${elapsed})`);
  }

  private finish(symbol: string, message?: string): void {
    this.clearTimer();
    if (!this.enabled || !this.active) {
      this.active = false;
      return;
    }
    const elapsed = formatDuration(Date.now() - this.startedAt);
    const prefix = formatPrefix(this.step, this.total);
    const text = message ?? this.label;
    const lead = this.interactive ? CLEAR_LINE : '';
    this.stream.write(`${lead}${symbol} ${prefix}${text} (${elapsed})\n`);
    this.active = false;
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

/**
 * Run an async operation wrapped in a ProgressIndicator.
 * Guarantees spinner cleanup whether `fn` resolves or rejects.
 */
export const withProgress = async <T>(
  label: string,
  fn: (indicator: ProgressIndicator) => Promise<T>,
  options: ProgressOptions = {},
): Promise<T> => {
  const indicator = new ProgressIndicator(label, options).start();
  try {
    const result = await fn(indicator);
    indicator.succeed();
    return result;
  } catch (error) {
    indicator.fail();
    throw error;
  }
};
