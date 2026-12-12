/**
 * The few calls the alerts make to Telegram's Bot API, by plain fetch.
 *
 * The bot's token is part of every address called. So no address, and no
 * error text that could carry one, ever leaves this file: what is thrown is a
 * `TelegramError` with Telegram's own code and description, or a fixed
 * sentence for a network failure, with the token blanked out of both.
 */

export type Fetch = typeof fetch;

/** A bot token as BotFather hands it out: the bot's number, a colon, and a secret. */
export const TOKEN_SHAPE = /^\d{5,}:[A-Za-z0-9_-]{30,}$/;

export class TelegramError extends Error {
  /** Telegram's error code (an HTTP status), or 0 when there was no answer at all. */
  readonly code: number;
  /** Seconds Telegram asks us to wait, on a 429. */
  readonly retryAfter: number | null;

  constructor(code: number, message: string, retryAfter: number | null = null) {
    super(message);
    this.name = 'TelegramError';
    this.code = code;
    this.retryAfter = retryAfter;
  }

  /** The token is wrong or was revoked: trying again cannot help. */
  get badToken(): boolean {
    return this.code === 401 || this.code === 404;
  }

  /** The chat can no longer be written to: the person blocked the bot, or the account is gone. */
  get chatGone(): boolean {
    return this.code === 403 || (this.code === 400 && /chat not found|user is deactivated|chat_id is empty/i.test(this.message));
  }
}

export interface TgMessage {
  message_id: number;
  text?: string;
  chat: { id: number; type: string };
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
}

interface Answer<T> {
  ok: boolean;
  result?: T;
  error_code?: number;
  description?: string;
  parameters?: { retry_after?: number };
}

export class Telegram {
  private readonly token: string;
  private readonly fetchFn: Fetch;
  private readonly base: string;

  constructor(token: string, fetchFn: Fetch = fetch, base = 'https://api.telegram.org') {
    this.token = token;
    this.fetchFn = fetchFn;
    this.base = base;
  }

  private scrub(text: string): string {
    return text.split(this.token).join('[token]');
  }

  private async call<T>(method: string, body: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
    const timeout = AbortSignal.timeout(timeoutMs);
    let res: Response;
    try {
      res = await this.fetchFn(`${this.base}/bot${this.token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (e) {
      // Only the kind of failure is kept. The error itself may name the address, which holds the token.
      const kind = e instanceof Error ? e.name : 'Error';
      throw new TelegramError(0, this.scrub(`no answer from Telegram (${kind})`));
    }
    let json: Answer<T> | null = null;
    try {
      json = (await res.json()) as Answer<T>;
    } catch {
      // Not JSON: a proxy's error page, or nothing. The status still says what happened.
    }
    if (json?.ok && json.result !== undefined) return json.result;
    const retry = json?.parameters?.retry_after;
    throw new TelegramError(
      json?.error_code ?? res.status,
      this.scrub(json?.description ?? `Telegram answered ${res.status}`),
      typeof retry === 'number' && Number.isFinite(retry) ? retry : null,
    );
  }

  /** Who the bot is. Its username is what the site links to. */
  async getMe(): Promise<{ username: string }> {
    const me = await this.call<{ username?: string }>('getMe', {}, 15_000);
    if (!me.username) throw new TelegramError(0, 'Telegram did not say what the bot is called');
    return { username: me.username };
  }

  /**
   * Waits up to `waitSec` for messages sent to the bot, from `offset` on.
   * Telegram holds the request open and answers as soon as there is one.
   */
  getUpdates(offset: number, waitSec: number, signal?: AbortSignal): Promise<TgUpdate[]> {
    return this.call<TgUpdate[]>('getUpdates', { offset, timeout: waitSec, allowed_updates: ['message'] }, (waitSec + 15) * 1000, signal);
  }

  /** `html` is in Telegram's small subset of HTML: <b>, <a href>, <code>. Anything else must be escaped. */
  async sendMessage(chat: number, html: string): Promise<void> {
    await this.call<unknown>(
      'sendMessage',
      { chat_id: chat, text: html, parse_mode: 'HTML', link_preview_options: { is_disabled: true } },
      15_000,
    );
  }

  /** The list Telegram shows when someone types "/". */
  async setMyCommands(commands: { command: string; description: string }[]): Promise<void> {
    await this.call<unknown>('setMyCommands', { commands }, 15_000);
  }
}
