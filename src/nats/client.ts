/**
 * NATS Client Wrapper for Agent0
 *
 * Provides pub/sub, request/response, and streaming capabilities
 * Adapted from fanatics-botnet/src/nats/client.ts
 */

import {
  connect,
  NatsConnection,
  StringCodec,
  Subscription,
  Msg,
  ConnectionOptions,
} from 'nats';

export interface NATSClientOptions {
  servers?: string | string[];
  credentials?: string; // Path to .creds file for NATS Cloud
  token?: string; // Token auth
  reconnect?: boolean;
  maxReconnectAttempts?: number;
  reconnectTimeWait?: number;
  timeout?: number;
  name?: string; // Client name for identification
}

export class NATSClient {
  private nc: NatsConnection | null = null;
  private codec = StringCodec();
  private subscriptions: Map<string, Subscription> = new Map();
  private connected: boolean = false;
  private options: NATSClientOptions;

  constructor(options: NATSClientOptions = {}) {
    this.options = {
      servers: options.servers || process.env.NATS_URL || 'nats://localhost:4222',
      reconnect: options.reconnect !== false,
      maxReconnectAttempts: options.maxReconnectAttempts ?? -1,
      reconnectTimeWait: options.reconnectTimeWait ?? 2000,
      timeout: options.timeout ?? 30000,
      name: options.name || 'agent0',
      ...options,
    };
  }

  async connect(): Promise<void> {
    try {
      console.log(`[NATS] Connecting to ${this.options.servers}...`);

      const connectionOpts: ConnectionOptions = {
        servers: this.options.servers,
        reconnect: this.options.reconnect,
        maxReconnectAttempts: this.options.maxReconnectAttempts,
        reconnectTimeWait: this.options.reconnectTimeWait,
        name: this.options.name,
      };

      // Add credentials if provided (for NATS Cloud)
      if (this.options.credentials) {
        const fs = await import('fs');
        const credsContent = fs.readFileSync(this.options.credentials, 'utf-8');
        // Parse creds file format
        connectionOpts.authenticator = this.parseCredsFile(credsContent);
      }

      if (this.options.token) {
        connectionOpts.token = this.options.token;
      }

      this.nc = await connect(connectionOpts);
      this.connected = true;

      console.log(`[NATS] Connected successfully`);

      // Monitor connection status
      this.monitorConnection();
    } catch (error) {
      console.error(`[NATS] Connection failed:`, error);
      throw error;
    }
  }

  private parseCredsFile(content: string): any {
    // NATS .creds files contain both user JWT and nkey seed
    // The nats library handles this internally when we pass the creds content
    return undefined; // Let the library handle it via credsFile option
  }

  private async monitorConnection(): Promise<void> {
    if (!this.nc) return;

    (async () => {
      for await (const status of this.nc!.status()) {
        const timestamp = new Date().toISOString();
        switch (status.type) {
          case 'disconnect':
            this.connected = false;
            console.log(`[NATS ${timestamp}] Disconnected`);
            break;
          case 'reconnect':
            this.connected = true;
            console.log(`[NATS ${timestamp}] Reconnected`);
            break;
          case 'error':
            console.error(`[NATS ${timestamp}] Error:`, status.data);
            break;
          default:
            console.log(`[NATS ${timestamp}] ${status.type}:`, status.data);
        }
      }
    })();
  }

  async disconnect(): Promise<void> {
    if (!this.nc) return;

    try {
      for (const [topic, sub] of this.subscriptions) {
        await sub.unsubscribe();
      }
      this.subscriptions.clear();

      await this.nc.drain();
      await this.nc.close();
      this.connected = false;
      console.log('[NATS] Disconnected');
    } catch (error) {
      console.error('[NATS] Error during disconnect:', error);
    }
  }

  /**
   * Publish a message (fire and forget)
   */
  async publish<T>(topic: string, data: T): Promise<void> {
    if (!this.nc) throw new Error('Not connected to NATS');

    const payload = this.codec.encode(JSON.stringify(data));
    this.nc.publish(topic, payload);
  }

  /**
   * Subscribe to a topic with callback
   */
  async subscribe<T>(
    topic: string,
    callback: (data: T, msg: Msg) => void | Promise<void>,
    queueGroup?: string  // Optional queue group - only one subscriber in group gets each message
  ): Promise<Subscription> {
    if (!this.nc) throw new Error('Not connected to NATS');

    const subKey = queueGroup ? `${topic}:${queueGroup}` : topic;
    if (this.subscriptions.has(subKey)) {
      console.log(`[NATS] Already subscribed to ${subKey}`);
      return this.subscriptions.get(subKey)!;
    }

    const sub = queueGroup
      ? this.nc.subscribe(topic, { queue: queueGroup })
      : this.nc.subscribe(topic);
    this.subscriptions.set(subKey, sub);

    (async () => {
      for await (const msg of sub) {
        try {
          const payload = this.codec.decode(msg.data);
          const data = JSON.parse(payload) as T;
          await callback(data, msg);
        } catch (error) {
          console.error(`[NATS] Error processing message on ${topic}:`, error);
        }
      }
    })();

    console.log(`[NATS] Subscribed to ${topic}`);
    return sub;
  }

  /**
   * Subscribe to streaming responses (multiple messages expected)
   */
  async subscribeStream<T>(
    topic: string,
    onMessage: (data: T) => void,
    onComplete?: () => void,
    timeoutMs: number = 300000 // 5 min default for investigations
  ): Promise<() => void> {
    if (!this.nc) throw new Error('Not connected to NATS');

    const sub = this.nc.subscribe(topic);
    let timeoutHandle: NodeJS.Timeout | null = null;

    const cleanup = () => {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      sub.unsubscribe();
      this.subscriptions.delete(topic);
    };

    // Set timeout
    timeoutHandle = setTimeout(() => {
      console.log(`[NATS] Stream timeout on ${topic}`);
      cleanup();
      onComplete?.();
    }, timeoutMs);

    this.subscriptions.set(topic, sub);

    (async () => {
      for await (const msg of sub) {
        try {
          const payload = this.codec.decode(msg.data);
          const data = JSON.parse(payload) as T;
          onMessage(data);

          // Check if this is the final message
          if ((data as any).isComplete) {
            cleanup();
            onComplete?.();
            break;
          }
        } catch (error) {
          console.error(`[NATS] Error in stream ${topic}:`, error);
        }
      }
    })();

    return cleanup;
  }

  /**
   * Request-response pattern
   */
  async request<TReq, TRes>(
    topic: string,
    data: TReq,
    options?: { timeout?: number }
  ): Promise<TRes> {
    if (!this.nc) throw new Error('Not connected to NATS');

    const timeout = options?.timeout || this.options.timeout || 30000;
    const payload = this.codec.encode(JSON.stringify(data));

    try {
      const response = await this.nc.request(topic, payload, { timeout });
      const responsePayload = this.codec.decode(response.data);
      return JSON.parse(responsePayload) as TRes;
    } catch (error) {
      if (error instanceof Error && error.message.includes('timeout')) {
        throw new Error(`Request to ${topic} timed out after ${timeout}ms`);
      }
      throw error;
    }
  }

  /**
   * Subscribe to a topic and respond to requests (request-reply pattern)
   * Used when another service calls request() and expects a response
   */
  async respondTo<TReq, TRes>(
    topic: string,
    handler: (data: TReq) => Promise<TRes>,
    queueGroup?: string
  ): Promise<Subscription> {
    return this.subscribe<TReq>(topic, async (data, msg) => {
      if (msg.reply) {
        try {
          const response = await handler(data);
          const payload = this.codec.encode(JSON.stringify(response));
          this.nc!.publish(msg.reply, payload);
        } catch (error) {
          console.error(`[NATS] Error handling request on ${topic}:`, error);
          // Send error response
          const errorPayload = this.codec.encode(JSON.stringify({
            error: error instanceof Error ? error.message : 'Unknown error'
          }));
          this.nc!.publish(msg.reply, errorPayload);
        }
      }
    }, queueGroup);
  }

  /**
   * Request from multiple responders (broadcast)
   */
  async requestMany<TReq, TRes>(
    topic: string,
    data: TReq,
    options?: { timeout?: number; minResponses?: number }
  ): Promise<TRes[]> {
    if (!this.nc) throw new Error('Not connected to NATS');

    const timeout = options?.timeout || 3000;
    const responses: TRes[] = [];

    const inbox = `_INBOX.${Math.random().toString(36).substring(2, 15)}`;
    const sub = this.nc.subscribe(inbox);

    const payload = this.codec.encode(JSON.stringify(data));
    this.nc.publish(topic, payload, { reply: inbox });

    const timeoutPromise = new Promise<void>((resolve) => {
      setTimeout(resolve, timeout);
    });

    const collectResponses = (async () => {
      for await (const msg of sub) {
        try {
          const responsePayload = this.codec.decode(msg.data);
          if (!responsePayload || responsePayload.trim() === '') continue;
          const response = JSON.parse(responsePayload) as TRes;
          responses.push(response);

          if (options?.minResponses && responses.length >= options.minResponses) {
            break;
          }
        } catch {
          continue;
        }
      }
    })();

    await Promise.race([collectResponses, timeoutPromise]);
    await sub.unsubscribe();

    return responses;
  }

  async unsubscribe(topic: string): Promise<void> {
    const sub = this.subscriptions.get(topic);
    if (sub) {
      await sub.unsubscribe();
      this.subscriptions.delete(topic);
      console.log(`[NATS] Unsubscribed from ${topic}`);
    }
  }

  isConnected(): boolean {
    return this.connected && this.nc !== null;
  }

  getConnection(): NatsConnection | null {
    return this.nc;
  }
}

/**
 * Factory function
 */
export async function createNATSClient(
  options?: NATSClientOptions
): Promise<NATSClient> {
  const client = new NATSClient(options);
  await client.connect();
  return client;
}
