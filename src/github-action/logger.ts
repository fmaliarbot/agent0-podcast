/**
 * Structured Logger for Error Patrol GitHub Action
 *
 * Provides:
 *   - ANSI colors for GHA log output
 *   - GitHub Actions ::group:: / ::endgroup:: for collapsible sections
 *   - ::error:: / ::warning:: / ::notice:: workflow annotations
 *   - Structured event collection for JSON report
 */

// ---------------------------------------------------------------------------
// ANSI Color Codes (supported by GitHub Actions log renderer)
// ---------------------------------------------------------------------------

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
} as const;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type LogLevel = 'debug' | 'info' | 'success' | 'warn' | 'error';

export interface LogEvent {
  timestamp: string;
  level: LogLevel;
  component: string;
  message: string;
  data?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Logger Class
// ---------------------------------------------------------------------------

class Logger {
  private events: LogEvent[] = [];
  private component = 'agent0';

  // -- Core log methods -----------------------------------------------------

  /** Debug message (dim, only shown when AGENT0_DEBUG=true) */
  debug(message: string, data?: Record<string, unknown>): void {
    if (process.env.AGENT0_DEBUG !== 'true') return;
    this.emit('debug', message, data);
    console.log(`${ANSI.dim}[debug] ${message}${ANSI.reset}`);
  }

  /** Info message (cyan prefix) */
  info(message: string, data?: Record<string, unknown>): void {
    this.emit('info', message, data);
    console.log(`${ANSI.cyan}ℹ${ANSI.reset} ${message}`);
  }

  /** Success message (green prefix) */
  success(message: string, data?: Record<string, unknown>): void {
    this.emit('success', message, data);
    console.log(`${ANSI.green}✓${ANSI.reset} ${message}`);
  }

  /** Warning (yellow prefix + GHA ::warning:: annotation) */
  warn(message: string, data?: Record<string, unknown>): void {
    this.emit('warn', message, data);
    console.log(`${ANSI.yellow}⚠${ANSI.reset} ${message}`);
    this.annotate('warning', message);
  }

  /** Error (red prefix + GHA ::error:: annotation) */
  error(message: string, data?: Record<string, unknown>): void {
    this.emit('error', message, data);
    console.log(`${ANSI.red}✗${ANSI.reset} ${message}`);
    this.annotate('error', message);
  }

  /** Error detail -- logs the full error object without an annotation */
  errorDetail(message: string, err?: unknown): void {
    console.error(`  ${ANSI.dim}${message}${ANSI.reset}`, err || '');
  }

  // -- Formatting helpers ---------------------------------------------------

  /** Bold header banner */
  header(title: string): void {
    const line = '─'.repeat(Math.min(title.length + 4, 60));
    console.log('');
    console.log(`${ANSI.bold}${ANSI.cyan}${line}${ANSI.reset}`);
    console.log(`${ANSI.bold}${ANSI.cyan}  ${title}${ANSI.reset}`);
    console.log(`${ANSI.bold}${ANSI.cyan}${line}${ANSI.reset}`);
    console.log('');
  }

  /** Key-value pair (label dimmed, value normal) */
  kv(label: string, value: string | number): void {
    console.log(`  ${ANSI.dim}${label}:${ANSI.reset} ${value}`);
  }

  /** Dim metadata line */
  meta(message: string): void {
    console.log(`  ${ANSI.dim}${message}${ANSI.reset}`);
  }

  /** Separator line */
  separator(): void {
    console.log(`${ANSI.dim}${'─'.repeat(50)}${ANSI.reset}`);
  }

  /** Simple aligned table from rows of strings */
  table(headers: string[], rows: string[][]): void {
    const allRows = [headers, ...rows];
    const widths = headers.map((_, col) =>
      Math.max(...allRows.map((row) => (row[col] || '').length)),
    );

    // Header
    const headerLine = headers.map((h, i) => h.padEnd(widths[i])).join('  ');
    console.log(`  ${ANSI.bold}${headerLine}${ANSI.reset}`);
    console.log(`  ${widths.map((w) => '─'.repeat(w)).join('  ')}`);

    // Rows
    for (const row of rows) {
      const line = row.map((cell, i) => cell.padEnd(widths[i])).join('  ');
      console.log(`  ${line}`);
    }
  }

  // -- GitHub Actions groups ------------------------------------------------

  /** Collapsible group in GHA logs. Supports sync and async callbacks. */
  async group<T>(title: string, fn: () => T | Promise<T>): Promise<T> {
    console.log(`::group::${ANSI.bold}${title}${ANSI.reset}`);
    try {
      const result = await fn();
      console.log('::endgroup::');
      return result;
    } catch (err) {
      console.log('::endgroup::');
      throw err;
    }
  }

  // -- GitHub Actions annotations -------------------------------------------

  /** Emit a GHA workflow annotation (shows in Actions summary tab) */
  annotate(level: 'notice' | 'warning' | 'error', message: string): void {
    // Sanitize: GHA annotations must be single-line
    const singleLine = message.replace(/\r?\n/g, ' ').slice(0, 200);
    console.log(`::${level}::${singleLine}`);
  }

  // -- Component scoping ----------------------------------------------------

  /** Set the current component name for structured events */
  setComponent(name: string): void {
    this.component = name;
  }

  // -- Event collection -----------------------------------------------------

  /** Get all collected events (for JSON report) */
  getEvents(): LogEvent[] {
    return [...this.events];
  }

  /** Clear collected events */
  clearEvents(): void {
    this.events = [];
  }

  private emit(level: LogLevel, message: string, data?: Record<string, unknown>): void {
    this.events.push({
      timestamp: new Date().toISOString(),
      level,
      component: this.component,
      message,
      data,
    });
  }
}

// ---------------------------------------------------------------------------
// Singleton export
// ---------------------------------------------------------------------------

export const log = new Logger();
