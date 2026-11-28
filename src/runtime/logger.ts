import fsp from 'node:fs/promises';
import path from 'node:path';
import { LogFormat } from './config.js';

export type LogLevel = 'info' | 'warn' | 'error';

export interface BridgeLoggerOptions {
  format: LogFormat;
  service?: string;
  platform?: string;
  logFile?: string;
}

/**
 * Non-blocking structured logger supporting both human-readable text (CLI)
 * and JSON lines (AWS CloudWatch, Cloud Foundry Loggregator, Loki, Splunk,
 * Windows Event Forwarding, systemd journald).
 */
export class BridgeLogger {
  private readonly format: LogFormat;
  private readonly service: string;
  private readonly platform: string;
  private readonly logFile?: string;
  private fileQueue: Promise<void> = Promise.resolve();

  constructor(options: BridgeLoggerOptions) {
    this.format = options.format;
    this.service = options.service ?? 'numberone-bridge';
    this.platform = options.platform ?? 'standalone';
    this.logFile = options.logFile;
  }

  public info(message: string, fields?: Record<string, unknown>): void {
    this.emit('info', message, fields);
  }

  public warn(message: string, fields?: Record<string, unknown>): void {
    this.emit('warn', message, fields);
  }

  public error(message: string, fields?: Record<string, unknown>): void {
    this.emit('error', message, fields);
  }

  public async flush(): Promise<void> {
    await this.fileQueue.catch(() => undefined);
  }

  private emit(level: LogLevel, message: string, fields?: Record<string, unknown>): void {
    const timestamp = new Date().toISOString();
    let line: string;

    if (this.format === 'json') {
      line = JSON.stringify({
        ts: timestamp,
        level,
        service: this.service,
        platform: this.platform,
        msg: message,
        ...(fields ?? {})
      });
    } else {
      const suffix =
        fields && Object.keys(fields).length > 0
          ? ' ' +
            Object.entries(fields)
              .filter(([, v]) => v !== undefined)
              .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
              .join(' ')
          : '';
      line = `[n1-bridge] ${message}${suffix}`;
    }

    if (level === 'error') {
      console.error(line);
    } else if (level === 'warn') {
      console.warn(line);
    } else {
      console.log(line);
    }

    if (this.logFile) {
      const target = path.resolve(this.logFile);
      this.fileQueue = this.fileQueue
        .then(async () => {
          await fsp.mkdir(path.dirname(target), { recursive: true });
          await fsp.appendFile(target, `${line}\n`, 'utf8');
        })
        .catch(() => undefined);
    }
  }
}
