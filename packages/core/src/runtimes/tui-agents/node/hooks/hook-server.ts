import crypto from 'node:crypto';
import http from 'node:http';
import type { Logger } from '@emdash/shared/logger';
import type { HookEndpointStore } from './hook-endpoint-store';
import type { HookHandler, HookServerHandle } from './types';

export class TuiHookServer {
  private server: http.Server | null = null;
  private port = 0;
  private token = '';
  private starting: Promise<HookServerHandle> | null = null;
  private stopped = false;

  constructor(
    private readonly handler: HookHandler,
    private readonly logger: Logger,
    /** Keeps the endpoint across restarts. Without it every start uses a new port and token. */
    private readonly endpoints?: HookEndpointStore
  ) {}

  async ensureStarted(): Promise<HookServerHandle> {
    if (this.server && this.port > 0) return { port: this.port, token: this.token };
    this.starting ??= this.start().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async start(): Promise<HookServerHandle> {
    const saved = await this.endpoints?.load();
    if (saved) {
      try {
        return await this.listen(saved.port, saved.token);
      } catch (error) {
        // Whoever holds the port now may be sent the old token, so that is replaced too.
        this.logger.warn('TuiHookServer: saved port is unavailable; using a new one', {
          port: saved.port,
          code: (error as NodeJS.ErrnoException).code,
        });
      }
    }
    const handle = await this.listen(0, crypto.randomUUID());
    try {
      await this.endpoints?.save(handle);
    } catch (error) {
      this.logger.warn('TuiHookServer: could not save the hook endpoint', {
        code: (error as NodeJS.ErrnoException).code,
      });
    }
    return handle;
  }

  private listen(port: number, token: string): Promise<HookServerHandle> {
    this.token = token;
    const server = http.createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/hook') {
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.headers['x-emdash-token'] !== this.token) {
        this.logger.warn('TuiHookServer: rejected request with invalid token');
        res.writeHead(403);
        res.end();
        return;
      }

      let body = '';
      req.on('data', (chunk: Buffer) => {
        body += chunk.toString();
        if (body.length > 1_000_000) {
          req.destroy();
        }
      });

      req.on('end', () => {
        const ptyId = String(req.headers['x-emdash-pty-id'] || '');
        const type = String(req.headers['x-emdash-event-type'] || '');
        if (!ptyId || !type) {
          this.logger.warn('TuiHookServer: malformed request: missing ptyId or type headers');
          res.writeHead(400);
          res.end();
          return;
        }
        this.handler({ ptyId, type, body })
          .then(() => {
            res.writeHead(200);
            res.end();
          })
          .catch((error) => {
            this.logger.warn('TuiHookServer: handler error', { error: String(error) });
            res.writeHead(500);
            res.end();
          });
      });
    });

    return new Promise<HookServerHandle>((resolve, reject) => {
      server.listen(port, '127.0.0.1', () => {
        if (this.stopped) {
          server.close();
          reject(new Error('The hook server was stopped while starting'));
          return;
        }
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          this.port = addr.port;
        }
        this.server = server;
        this.logger.info('TuiHookServer: started', { port: this.port });
        resolve({ port: this.port, token: this.token });
      });
      server.on('error', (error) => {
        if (port === 0) {
          this.logger.error('TuiHookServer: failed to start', { error: String(error) });
        }
        if (this.server === server) {
          this.server = null;
          this.port = 0;
        }
        reject(error);
      });
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.server) {
      this.server.close();
      this.server = null;
      this.port = 0;
    }
  }
}
