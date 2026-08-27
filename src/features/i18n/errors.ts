import { loadLocale } from '@/features/i18n/localeStore';
import { t, type MessageKey } from '@/features/i18n/messages';

const ERROR_PREFIX = 'i18n:';

export function i18nError(key: MessageKey): Error {
  return new Error(`${ERROR_PREFIX}${key}`);
}

export function parseI18nErrorKey(message: string): MessageKey | null {
  if (!message.startsWith(ERROR_PREFIX)) {
    return null;
  }
  return message.slice(ERROR_PREFIX.length) as MessageKey;
}

export async function translateThrownError(
  error: unknown,
  fallbackKey: MessageKey,
): Promise<string> {
  const locale = await loadLocale();
  if (error instanceof Error) {
    const key = parseI18nErrorKey(error.message);
    if (key !== null) {
      return t(key, locale);
    }
    // 旧メッセージや未知エラーはそのまま返す
    if (error.message.length > 0 && !error.message.startsWith(ERROR_PREFIX)) {
      return error.message;
    }
  }
  return t(fallbackKey, locale);
}
