import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { type ProviderId, ProviderIdSchema } from '@ide/ai-protocol';

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(enc: Buffer): string;
}

export interface SecretStoreLike {
  setKey(provider: ProviderId, apiKey: string): Promise<void>;
  getKey(provider: ProviderId): Promise<string | null>;
  deleteKey(provider: ProviderId): Promise<void>;
  listConfiguredProviders(): Promise<ProviderId[]>;
}

export interface SecretStoreOptions {
  storageFilePath: string;
  safeStorage?: SafeStorageLike;
  devMasterSecret?: Buffer | string;
}

interface SafeStorageEnvelope {
  mode: 'safeStorage';
  data: string;
}

interface DevAesGcmEnvelope {
  mode: 'dev-aes-gcm';
  iv: string;
  tag: string;
  data: string;
}

type StoredSecretEnvelope = SafeStorageEnvelope | DevAesGcmEnvelope;

const DEV_KDF_SALT = 'ide-vscode-ai-contrib-secret-store-v1';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStoredEnvelope(value: unknown): value is StoredSecretEnvelope {
  if (!isRecord(value) || typeof value.data !== 'string') {
    return false;
  }
  if (value.mode === 'safeStorage') {
    return true;
  }
  if (value.mode === 'dev-aes-gcm') {
    return typeof value.iv === 'string' && typeof value.tag === 'string';
  }
  return false;
}

async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

export class SecretStore {
  readonly #storageFilePath: string;
  readonly #safeStorage?: SafeStorageLike;
  readonly #devMasterSecret?: Buffer | string;
  #derivedDevKey?: Buffer;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: SecretStoreOptions) {
    this.#storageFilePath = path.resolve(options.storageFilePath);
    this.#safeStorage = options.safeStorage;
    this.#devMasterSecret = options.devMasterSecret;
  }

  async setKey(provider: ProviderId, apiKey: string): Promise<void> {
    const validProvider = ProviderIdSchema.parse(provider);
    await this.#enqueue(async () => {
      const store = await this.#readStore();
      store[validProvider] = await this.#encryptForProvider(validProvider, apiKey);
      await writeFileAtomic(
        this.#storageFilePath,
        `${JSON.stringify(store, null, 2)}\n`
      );
    });
  }

  async getKey(provider: ProviderId): Promise<string | null> {
    const validProvider = ProviderIdSchema.parse(provider);
    return this.#enqueue(async () => {
      const store = await this.#readStore();
      const envelope = store[validProvider];
      if (!envelope) {
        return null;
      }
      return this.#decryptForProvider(validProvider, envelope);
    });
  }

  async deleteKey(provider: ProviderId): Promise<void> {
    const validProvider = ProviderIdSchema.parse(provider);
    await this.#enqueue(async () => {
      const store = await this.#readStore();
      if (!(validProvider in store)) {
        return;
      }
      delete store[validProvider];
      await writeFileAtomic(
        this.#storageFilePath,
        `${JSON.stringify(store, null, 2)}\n`
      );
    });
  }

  async listConfiguredProviders(): Promise<ProviderId[]> {
    return this.#enqueue(async () => {
      const store = await this.#readStore();
      const providers: ProviderId[] = [];
      for (const key of Object.keys(store)) {
        const parsed = ProviderIdSchema.safeParse(key);
        if (parsed.success) {
          providers.push(parsed.data);
        }
      }
      return providers;
    });
  }

  #enqueue<T>(op: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(op, op);
    this.#queue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  async #readStore(): Promise<Partial<Record<ProviderId, StoredSecretEnvelope>>> {
    let raw: string;
    try {
      raw = await fs.readFile(this.#storageFilePath, 'utf8');
    } catch (err) {
      if (
        typeof err === 'object' &&
        err !== null &&
        'code' in err &&
        (err as { code?: unknown }).code === 'ENOENT'
      ) {
        return {};
      }
      throw err;
    }

    if (raw.trim().length === 0) {
      return {};
    }

    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      throw new Error('Invalid secret store format: expected JSON object');
    }

    const result: Partial<Record<ProviderId, StoredSecretEnvelope>> = {};
    for (const [key, value] of Object.entries(parsed)) {
      const provider = ProviderIdSchema.safeParse(key);
      if (provider.success && isStoredEnvelope(value)) {
        result[provider.data] = value;
      }
    }
    return result;
  }

  #canUseSafeStorage(): boolean {
    return Boolean(this.#safeStorage && this.#safeStorage.isEncryptionAvailable());
  }

  async #encryptForProvider(
    provider: ProviderId,
    apiKey: string
  ): Promise<StoredSecretEnvelope> {
    if (this.#canUseSafeStorage() && this.#safeStorage) {
      const cipherBuf = this.#safeStorage.encryptString(apiKey);
      return {
        mode: 'safeStorage',
        data: cipherBuf.toString('base64'),
      };
    }

    const key = await this.#getDevKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(provider, 'utf8'));
    const encrypted = Buffer.concat([
      cipher.update(apiKey, 'utf8'),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return {
      mode: 'dev-aes-gcm',
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: encrypted.toString('base64'),
    };
  }

  async #decryptForProvider(
    provider: ProviderId,
    envelope: StoredSecretEnvelope
  ): Promise<string> {
    if (envelope.mode === 'safeStorage') {
      if (!this.#canUseSafeStorage() || !this.#safeStorage) {
        throw new Error(
          `Cannot decrypt '${provider}' secret: OS safeStorage encryption is unavailable`
        );
      }
      return this.#safeStorage.decryptString(Buffer.from(envelope.data, 'base64'));
    }

    const key = await this.#getDevKey();
    const iv = Buffer.from(envelope.iv, 'base64');
    const tag = Buffer.from(envelope.tag, 'base64');
    const ciphertext = Buffer.from(envelope.data, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(provider, 'utf8'));
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plain.toString('utf8');
  }

  async #getDevKey(): Promise<Buffer> {
    if (this.#derivedDevKey) {
      return this.#derivedDevKey;
    }

    if (this.#devMasterSecret !== undefined) {
      this.#derivedDevKey = crypto.scryptSync(
        this.#devMasterSecret,
        DEV_KDF_SALT,
        32
      );
      return this.#derivedDevKey;
    }

    const keyFilePath = `${this.#storageFilePath}.key`;
    await fs.mkdir(path.dirname(keyFilePath), { recursive: true, mode: 0o700 });

    try {
      const existingB64 = (await fs.readFile(keyFilePath, 'utf8')).trim();
      const existingKey = Buffer.from(existingB64, 'base64');
      if (existingKey.length === 32) {
        this.#derivedDevKey = existingKey;
        return existingKey;
      }
    } catch (err) {
      if (
        !(
          typeof err === 'object' &&
          err !== null &&
          'code' in err &&
          (err as { code?: unknown }).code === 'ENOENT'
        )
      ) {
        throw err;
      }
    }

    const newKey = crypto.randomBytes(32);
    try {
      await fs.writeFile(keyFilePath, newKey.toString('base64'), {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      });
      this.#derivedDevKey = newKey;
      return newKey;
    } catch (err) {
      if (
        typeof err === 'object' &&
        err !== null &&
        'code' in err &&
        (err as { code?: unknown }).code === 'EEXIST'
      ) {
        const existingB64 = (await fs.readFile(keyFilePath, 'utf8')).trim();
        const existingKey = Buffer.from(existingB64, 'base64');
        if (existingKey.length === 32) {
          this.#derivedDevKey = existingKey;
          return existingKey;
        }
      }
      throw err;
    }
  }
}
