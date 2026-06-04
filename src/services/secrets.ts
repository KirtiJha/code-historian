/**
 * Secret storage for API keys.
 *
 * Previously API keys were stored in VS Code settings (settings.json), which is
 * synced across machines in plaintext. This manager moves them into VS Code's
 * encrypted SecretStorage. On first run it migrates any keys already present in
 * settings into SecretStorage and clears the plaintext values.
 *
 * Values are cached in memory after initialization so the synchronous config
 * getters (getEmbeddingConfig / getLLMConfig) can read them without awaiting.
 */

import * as vscode from 'vscode';
import { EXTENSION_ID } from '../constants';
import { logger } from '../utils/logger';

/** Setting keys (relative to the extension id) that hold secrets. */
export const SECRET_SETTING_KEYS = [
  'embedding.huggingfaceApiKey',
  'embedding.openaiApiKey',
  'llm.openaiApiKey',
  'llm.anthropicApiKey',
  'llm.googleApiKey',
  'llm.azureApiKey',
  'llm.groqApiKey',
  'llm.mistralApiKey',
  'llm.cohereApiKey',
] as const;

class SecretsManager {
  private cache = new Map<string, string>();
  private storage: vscode.SecretStorage | null = null;

  /** Load secrets and migrate any plaintext keys out of settings.json. */
  async initialize(context: vscode.ExtensionContext): Promise<void> {
    this.storage = context.secrets;
    const config = vscode.workspace.getConfiguration(EXTENSION_ID);

    for (const key of SECRET_SETTING_KEYS) {
      const secretId = `${EXTENSION_ID}.${key}`;
      let value = await this.storage.get(secretId);

      // Migrate a plaintext setting into secret storage, then scrub it.
      const settingValue = config.get<string>(key);
      if ((!value || value.length === 0) && settingValue && settingValue.length > 0) {
        await this.storage.store(secretId, settingValue);
        value = settingValue;
        try {
          await config.update(key, '', vscode.ConfigurationTarget.Global);
        } catch {
          // Non-fatal: the key is safely in SecretStorage even if we can't clear it.
        }
        logger.info(`Migrated ${key} to encrypted secret storage`);
      }

      if (value) {
        this.cache.set(key, value);
      }
    }
  }

  /** Synchronously read a secret from the in-memory cache. */
  get(key: string): string | undefined {
    return this.cache.get(key);
  }

  /** Store (or, with an empty value, delete) a secret. */
  async set(key: string, value: string | undefined): Promise<void> {
    if (!this.storage) {
      return;
    }
    const secretId = `${EXTENSION_ID}.${key}`;
    if (value && value.length > 0) {
      await this.storage.store(secretId, value);
      this.cache.set(key, value);
    } else {
      await this.storage.delete(secretId);
      this.cache.delete(key);
    }
  }

  /** True if the given setting key holds a secret. */
  isSecretKey(key: string): boolean {
    return (SECRET_SETTING_KEYS as readonly string[]).includes(key);
  }
}

export const secrets = new SecretsManager();
