export type LogDomain = "comment" | "modaction" | "scheduler" | "report" | "storage" | "app";

export interface DomainLogger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

/**
 * Creates a domain-prefixed logger mapping to standard console methods.
 * - debug -> console.debug with `[debug]` tag (visible with `devvit logs -v`)
 * - info  -> console.info (visible in default `devvit logs` as `[INFO]`)
 * - warn  -> console.warn
 * - error -> console.error
 *
 * @param domain Subsystem domain name (e.g. 'comment', 'modaction', 'report', 'storage')
 * @returns DomainLogger instance
 */
export function createLogger(domain: LogDomain): DomainLogger {
  const prefix = `[${domain}]`;
  return {
    debug: (message: string, ...args: unknown[]) => console.debug(`[debug] ${prefix} ${message}`, ...args),
    info: (message: string, ...args: unknown[]) => console.info(`${prefix} ${message}`, ...args),
    warn: (message: string, ...args: unknown[]) => console.warn(`${prefix} ${message}`, ...args),
    error: (message: string, ...args: unknown[]) => console.error(`${prefix} ${message}`, ...args),
  };
}

export const logger = {
  comment: createLogger("comment"),
  modaction: createLogger("modaction"),
  scheduler: createLogger("scheduler"),
  report: createLogger("report"),
  storage: createLogger("storage"),
  app: createLogger("app"),
};
